import { createHash } from "node:crypto";
import { Reader, Builder } from "@contentauth/c2pa-node";

/**
 * Oprindo TypeScript SDK — three verbs: mark, verify, evidence.
 *
 * CONTENT-LOCAL BY DEFAULT: `mark` assembles and embeds the C2PA manifest on
 * YOUR machine. The only thing sent to Oprindo is the claim structure —
 * kilobytes of metadata and hashes. Your media bytes never leave your
 * process in this mode.
 */

export interface OprindoConfig {
  apiKey: string;
  baseUrl?: string;
}

export interface MarkOptions {
  /** Your product's generator identity, shown in the manifest. */
  generator: { name: string; version: string };
  /** AI provenance action; defaults to c2pa.created + trainedAlgorithmicMedia. */
  actions?: {
    action: "c2pa.created" | "c2pa.edited";
    digitalSourceType: string;
    softwareAgent?: string;
  }[];
  title?: string;
}

export interface Asset {
  buffer: Buffer;
  mimeType: "image/jpeg" | "image/png";
}

export interface MarkResult {
  asset: Asset;
  trustState: "sandbox" | "pre_conformance" | "trusted";
  evidenceId: string;
  timestampIncluded: boolean;
}

export interface VerifyResult {
  manifestPresent: boolean;
  claimGenerator: string | null;
  assertions: { label: string; data: unknown }[];
  validationStatus: { code: string; explanation: string | null }[];
}

const DEFAULT_ACTIONS = [
  {
    action: "c2pa.created" as const,
    digitalSourceType:
      "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia",
  },
];

const sha256hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export class Oprindo {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OprindoConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? "https://api.oprindo.com").replace(/\/$/, "");
  }

  /**
   * Mark an asset: local manifest assembly → remote claim signing → local
   * embed. Media bytes stay local; only the claim is transmitted.
   */
  async mark(asset: Asset, opts: MarkOptions): Promise<MarkResult> {
    const actions = opts.actions ?? DEFAULT_ACTIONS;
    const assetSha256 = sha256hex(asset.buffer);
    // Sandbox (test-key) signatures must carry a visible sandbox marker in
    // generator info — the platform refuses them otherwise (trust-state
    // honesty). Applied automatically so the manifest and the claim agree.
    const isTestKey = this.apiKey.startsWith("opr_test_");
    const generator = {
      version: opts.generator.version,
      name:
        isTestKey && !opts.generator.name.toLowerCase().includes("oprindo-sandbox")
          ? `${opts.generator.name} (oprindo-sandbox)`
          : opts.generator.name,
    };
    interface SignResp {
      cose_sign1?: string;
      trust_state: MarkResult["trustState"];
      evidence_id: string;
      timestamp_included?: boolean;
    }
    let signResponse: SignResp | null = null;

    const RESERVE_SIZE = 30_000;
    const signViaOprindo = async (toBeSigned: Buffer): Promise<Buffer> => {
      const body = {
        reserve_size: RESERVE_SIZE,
        claim: {
          claim_version: 1,
          instance_id: `xmp:iid:${sha256hex(asset.buffer).slice(0, 32)}`,
          format: asset.mimeType,
          ...(opts.title ? { title: opts.title } : {}),
          claim_generator_info: generator,
          assertions: [{ label: "c2pa.actions", data: { actions } }],
          asset_sha256: assetSha256,
          claim_sha256: sha256hex(toBeSigned),
        },
        claim_bytes_b64: toBeSigned.toString("base64"),
      };
      const res = await fetch(`${this.baseUrl}/v1/sign-claim`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        throw new OprindoError(
          typeof data.error === "string" ? data.error : "signing_failed",
          res.status,
        );
      }
      const resp = data as unknown as SignResp;
      signResponse = resp;
      if (!resp.cose_sign1) {
        throw new OprindoError("signing_failed", 502, "no COSE signature in response");
      }
      return Buffer.from(resp.cose_sign1, "base64");
    };

    const builder = Builder.withJson({
      claim_generator_info: [{ name: generator.name, version: generator.version }],
      format: asset.mimeType,
      ...(opts.title ? { title: opts.title } : {}),
      assertions: [{ label: "c2pa.actions", data: { actions } }],
    } as Parameters<typeof Builder.withJson>[0]);

    const output: { buffer: Buffer | null } = { buffer: null };
    // directCoseHandling: the Oprindo service returns a fully-formed
    // COSE_Sign1 padded to exactly RESERVE_SIZE. certs must be an array
    // even though the chain rides inside the returned COSE.
    await builder.signConfigAsync(
      (claimBytes: Buffer) => signViaOprindo(claimBytes),
      { alg: "es256", certs: [], reserveSize: RESERVE_SIZE, directCoseHandling: true },
      { buffer: asset.buffer, mimeType: asset.mimeType },
      output,
    );
    if (!signResponse) throw new OprindoError("signing_failed", 502, "signer was not invoked");
    if (!output.buffer) throw new OprindoError("signing_failed", 502, "no signed asset produced");
    const r: SignResp = signResponse;

    return {
      asset: { buffer: output.buffer, mimeType: asset.mimeType },
      trustState: r.trust_state,
      evidenceId: r.evidence_id,
      timestampIncluded: r.timestamp_included ?? false,
    };
  }

  /** Verify locally (no network): parse and validate the embedded manifest. */
  async verify(asset: Asset): Promise<VerifyResult> {
    const reader = await Reader.fromAsset({ buffer: asset.buffer, mimeType: asset.mimeType });
    const am = reader?.getActive();
    if (!reader || !am) {
      return { manifestPresent: false, claimGenerator: null, assertions: [], validationStatus: [] };
    }
    const info = (am as { claim_generator_info?: { name?: string; version?: string }[] })
      .claim_generator_info;
    const claimGenerator =
      (am as { claim_generator?: string }).claim_generator ??
      (info && info.length > 0
        ? info.map((i) => (i.version ? `${i.name}/${i.version}` : `${i.name}`)).join(" ")
        : null);
    const results = reader.json().validation_results as
      | { activeManifest?: { failure?: { code?: string; explanation?: string }[] } }
      | undefined;
    return {
      manifestPresent: true,
      claimGenerator,
      assertions: (am.assertions ?? []).map((a: { label?: string; data?: unknown }) => ({
        // Read-side labels surface versioned (c2pa.actions.v2); report the family.
        label: (a.label ?? "").replace(/\.v(\d+)$/, ""),
        data: a.data,
      })),
      validationStatus: (results?.activeManifest?.failure ?? []).map((v) => ({
        code: v.code ?? "unknown",
        explanation: v.explanation ?? null,
      })),
    };
  }

  /** Fetch your implementation-evidence records (paginated). */
  async evidence(query: { from?: string; to?: string; cursor?: string } = {}): Promise<{
    records: unknown[];
    next_cursor: string | null;
  }> {
    const params = new URLSearchParams();
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
    if (query.cursor) params.set("cursor", query.cursor);
    const res = await fetch(`${this.baseUrl}/v1/evidence?${params}`, {
      headers: { authorization: `Bearer ${this.apiKey}` },
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new OprindoError(typeof data.error === "string" ? data.error : "request_failed", res.status);
    }
    return data as { records: unknown[]; next_cursor: string | null };
  }
}

export class OprindoError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "OprindoError";
  }
}
