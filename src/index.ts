import { createHash, randomBytes } from "node:crypto";
import { Reader, Builder } from "@contentauth/c2pa-node";
import { withActionsAssertionFirst } from "./c2pa/claim-order.js";
import {
  manifestStoreFragments,
  readManifestStore,
  replaceInStore,
  writeManifestStore,
} from "./c2pa/manifest-store.js";
import { mapValueSpans, readTextString } from "./c2pa/cbor-span.js";
import { BUILDER_SETTINGS, READER_SETTINGS } from "./c2pa/settings.js";
import { avifDimensions } from "./c2pa/avif.js";
import { webpDimensions } from "./c2pa/webp.js";

/**
 * Oprindo TypeScript SDK — three verbs: mark, verify, evidence.
 *
 * CONTENT-LOCAL BY DEFAULT: `mark` assembles and embeds the C2PA manifest on
 * YOUR machine. The only thing sent to Oprindo is the claim structure —
 * kilobytes of metadata and hashes. Your media bytes never leave your
 * process in this mode.
 *
 * Output conforms to the C2PA Conformance Program requirements applied to
 * Oprindo's own generator product: every assertion in `created_assertions`
 * with the actions assertion first, trust lists loaded on the validation and
 * ingredient-ingestion paths, and an inception action that reflects where the
 * content actually came from.
 */

export interface OprindoConfig {
  apiKey: string;
  baseUrl?: string;
  /** Set to false to restrict marking and verification to JPEG and PNG. */
  extendedFormats?: boolean;
}

export interface MarkAction {
  /**
   * `c2pa.created` — this asset originated with your product.
   * `c2pa.opened`  — it arrived already carrying provenance; you are adding to
   *                  a chain rather than starting one.
   * `c2pa.edited`  — a modification. Not a valid INCEPTION action on its own;
   *                  it must accompany one of the above.
   */
  action: "c2pa.created" | "c2pa.opened" | "c2pa.edited";
  /**
   * Required for `c2pa.created` and `c2pa.edited`, and REFUSED for
   * `c2pa.opened`: the origin of content you merely opened is the parent
   * manifest's to state, not yours.
   */
  digitalSourceType?: string;
  softwareAgent?: string;
}

export interface MarkOptions {
  /** Your product's generator identity, shown in the manifest. */
  generator: { name: string; version: string };
  /**
   * Provenance actions. Omit this and the SDK picks the correct inception
   * action by inspecting the asset: `c2pa.created` with
   * `trainedAlgorithmicMedia` for content with no prior manifest, and
   * `c2pa.opened` for content that arrives with one.
   *
   * Supplying them yourself is supported, but `c2pa.created` over an asset
   * that already carries provenance is refused — see the class docs.
   */
  actions?: MarkAction[];
  title?: string;
}

export interface Asset {
  buffer: Buffer;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/avif";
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

const TRAINED_ALGORITHMIC_MEDIA =
  "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";

// The builder resolves this local label while preserving or generating the parent's ID.
const PARENT_INGREDIENT_LABEL = "oprindo-parent";

/** COSE_Sign1 is padded to exactly this by the signing service. */
const RESERVE_SIZE = 30_000;
const MAX_STILL_BYTES = 50 * 1024 * 1024;

const sha256hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// Match the worker's bounded still-image parsers before invoking native code.
// Check the MIME value at runtime too, since plain JS callers have no TS guard.
function assetError({ buffer, mimeType }: Asset, enabled: boolean): OprindoError | null {
  if (mimeType === "image/jpeg" || mimeType === "image/png") {
    const matches = mimeType === "image/jpeg"
      ? buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
      : buffer.toString("hex", 0, 8) === "89504e470d0a1a0a";
    return matches ? null : new OprindoError("asset_unreadable", 0, "media type mismatch");
  }
  if (!enabled || (mimeType !== "image/webp" && mimeType !== "image/avif")) {
    return new OprindoError("unsupported_format", 0, "media type is unsupported or disabled");
  }
  if (buffer.length > MAX_STILL_BYTES) {
    return new OprindoError("asset_unreadable", 0, "image exceeds 50 MiB");
  }
  const dims = mimeType === "image/webp" ? webpDimensions(buffer) : avifDimensions(buffer);
  if (!dims || dims.width > 12000 || dims.height > 12000 || dims.width * dims.height > 50_000_000) {
    return new OprindoError("asset_unreadable", 0, "invalid, oversized or unsupported still image");
  }
  return null;
}

async function readAsset(asset: Asset) {
  const reader = await Reader.fromAsset(asset, READER_SETTINGS);
  // The reader can report an absent manifest when all it received was an
  // unreadable store. Never replace pre-existing provenance with a fresh claim.
  if (
    (asset.mimeType === "image/webp" || asset.mimeType === "image/avif") &&
    !reader?.getActive() &&
    manifestStoreFragments(asset.buffer, asset.mimeType).length
  ) {
    throw new Error("embedded C2PA store has no readable active manifest");
  }
  return reader;
}

async function validateOutput(asset: Asset, state: MarkResult["trustState"]): Promise<boolean> {
  try {
    const reader = await readAsset(asset);
    if (!reader?.getActive()) return false;
    const store = reader.json();
    type Status = { code: string };
    const results = store.validation_results as
      | { activeManifest?: { success?: Status[]; failure?: Status[] } }
      | undefined;
    const active = results?.activeManifest;
    const failures = active?.failure ?? [];
    const codes = new Set(active?.success?.map(v => v.code));
    const binding = asset.mimeType === "image/avif" ? "assertion.bmffHash.match" : "assertion.dataHash.match";
    if (store.validation_state === "Invalid" || !codes.has("claimSignature.validated") || !codes.has(binding)) {
      return false;
    }
    if (state === "trusted") {
      return failures.length === 0 && codes.has("signingCredential.trusted") &&
        codes.has("timeStamp.trusted") && codes.has("timeStamp.validated");
    }
    return (state === "sandbox" || state === "pre_conformance") &&
      failures.every(v => v.code === "signingCredential.untrusted" || v.code === "timeStamp.untrusted");
  } catch {
    return false;
  }
}

/**
 * The inception action for an asset, chosen by what the asset actually is.
 *
 * C2PA requires the inception action to reflect origin: `c2pa.created` only
 * when the asset originates here, `c2pa.opened` when it arrived with prior
 * provenance. Asserting creation over ingested content claims an origin the
 * signer cannot vouch for — and `c2pa.opened` carries no digitalSourceType for
 * the same reason.
 */
function defaultActions(hasPriorManifest: boolean): MarkAction[] {
  return hasPriorManifest
    ? [{ action: "c2pa.opened" }]
    : [{ action: "c2pa.created", digitalSourceType: TRAINED_ALGORITHMIC_MEDIA }];
}

/**
 * Validate caller-supplied actions against what the asset is, and link
 * `c2pa.opened` to the ingredient it opened.
 *
 * The link is mandatory: "Any c2pa.opened or c2pa.placed action must have an
 * associated ingredient identified by the ingredientIds parameter field."
 * Without it c2pa-rs raises assertion.action.ingredientMismatch and the whole
 * asset reads Invalid — an unlinked c2pa.opened is worse than the wrong-action
 * problem it fixes.
 */
function resolveActions(
  actions: MarkAction[],
  hasPriorManifest: boolean,
): (MarkAction & { parameters?: { ingredientIds: string[] } })[] {
  return actions.map((action) => {
    if (action.action === "c2pa.created" && hasPriorManifest) {
      throw new OprindoError(
        "action_not_permitted",
        0,
        "this asset already carries a C2PA manifest, so it was not created here — " +
          "use c2pa.opened, or omit `actions` and the SDK will choose correctly",
      );
    }
    if (action.action !== "c2pa.opened") return action;
    if (action.digitalSourceType !== undefined) {
      throw new OprindoError(
        "action_not_permitted",
        0,
        "c2pa.opened must not assert a digitalSourceType — the origin of content " +
          "you opened is the parent manifest's to state",
      );
    }
    if (!hasPriorManifest) {
      throw new OprindoError(
        "action_not_permitted",
        0,
        "c2pa.opened requested but this asset carries no prior manifest to open",
      );
    }
    return { ...action, parameters: { ingredientIds: [PARENT_INGREDIENT_LABEL] } };
  });
}

export class Oprindo {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly extendedFormats: boolean;

  constructor(config: OprindoConfig) {
    this.apiKey = config.apiKey;
    this.extendedFormats = config.extendedFormats === undefined || config.extendedFormats === true;
    this.baseUrl = (config.baseUrl ?? "https://api.oprindo.com").replace(/\/$/, "");
  }

  /**
   * Mark an asset: local manifest assembly → remote claim signing → local
   * embed. Media bytes stay local; only the claim is transmitted.
   */
  async mark(asset: Asset, opts: MarkOptions): Promise<MarkResult> {
    const error = assetError(asset, this.extendedFormats);
    if (error) throw error;
    const input = { buffer: asset.buffer, mimeType: asset.mimeType };
    // Whether the input already carries provenance decides both that a parentOf
    // ingredient is added and that c2pa.opened can name it, so it is settled
    // once, up front, and both follow from the same answer.
    //
    // This read must not FAIL OPEN. An unreadable manifest is not the same as no
    // manifest, and treating it as one would assert c2pa.created over content
    // that arrived with provenance — the precise overreach the inception-action
    // rule exists to prevent, reintroduced through an error path. Refuse instead.
    let hasPriorManifest: boolean;
    try {
      hasPriorManifest = (await readAsset(input)) !== null;
    } catch (err) {
      throw new OprindoError(
        "asset_unreadable",
        0,
        "this asset carries provenance that could not be read, so its origin cannot be " +
          `established and it will not be marked: ${(err as Error).message}`,
      );
    }
    const actions = resolveActions(
      opts.actions ?? defaultActions(hasPriorManifest),
      hasPriorManifest,
    );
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

    const signViaOprindo = async (toBeSigned: Buffer): Promise<Buffer> => {
      const field = mapValueSpans(toBeSigned, 0).get("instanceID");
      const instanceId = field && readTextString(toBeSigned, field.start);
      if (!instanceId) throw new OprindoError("signing_failed", 0, "missing claim instance ID");
      const body = {
        reserve_size: RESERVE_SIZE,
        claim: {
          claim_version: 1,
          instance_id: instanceId,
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
      if (typeof resp?.cose_sign1 !== "string" || !resp.cose_sign1) {
        throw new OprindoError("signing_failed", 502, "no COSE signature in response");
      }
      return Buffer.from(resp.cose_sign1, "base64");
    };

    const builder = Builder.withJson(
      {
        claim_generator_info: [{ name: generator.name, version: generator.version }],
        format: asset.mimeType,
        ...(opts.title ? { title: opts.title } : {}),
        assertions: [{ label: "c2pa.actions", data: {
          allActionsIncluded: false,
          actions: actions.map(({ softwareAgent, ...action }) => ({
            ...action, ...(softwareAgent?.trim() ? { softwareAgent: { name: softwareAgent } } : {}),
          })),
        } }],
      } as Parameters<typeof Builder.withJson>[0],
      BUILDER_SETTINGS,
    );

    // If the input already carries a manifest, reference it as an ingredient
    // (with its validation results) instead of silently orphaning the prior
    // provenance — the builder's default drops it.
    if (hasPriorManifest) {
      await builder.addIngredient(
        JSON.stringify({
          title: "source asset",
          relationship: "parentOf",
          label: PARENT_INGREDIENT_LABEL,
        }),
        input,
      );
    }

    // Two passes. c2pa-rs assembles a claim in a fixed order that never puts
    // the actions assertion first when a claim thumbnail or ingredient is
    // present, and offers no hook between building the claim and embedding it
    // (see c2pa/claim-order.ts). So the first pass signs with a random
    // placeholder — no network call, it exists only to make the SDK lay the
    // manifest store out — then the claim is permuted, signed for real, and
    // both the claim and the placeholder are overwritten in the store.
    //
    // Every rewrite is length-preserving, so JUMBF box lengths, JPEG segment
    // lengths and the hard binding stay valid; the hard binding covers the
    // asset EXCLUDING the manifest store, so editing the store cannot
    // invalidate it.
    //
    // Random, so the placeholder cannot collide with real store content and be
    // spliced twice.
    const placeholder = randomBytes(RESERVE_SIZE);
    let builtClaim: Buffer | null = null;
    const output: { buffer: Buffer | null } = { buffer: null };
    // directCoseHandling: the Oprindo service returns a fully-formed
    // COSE_Sign1 padded to exactly RESERVE_SIZE. certs must be an array
    // even though the chain rides inside the returned COSE.
    await builder.signConfigAsync(
      async (claimBytes: Buffer) => {
        builtClaim = Buffer.from(claimBytes);
        return placeholder;
      },
      { alg: "es256", certs: [], reserveSize: RESERVE_SIZE, directCoseHandling: true },
      input,
      output,
    );
    const staged = output.buffer;
    const claim: Buffer | null = builtClaim;
    if (!staged) throw new OprindoError("signing_failed", 502, "no signed asset produced");
    if (!claim) {
      throw new OprindoError("signing_failed", 502, "the SDK never presented a claim to sign");
    }

    // The final COSE occupies exactly the placeholder's space.
    if (asset.mimeType === "image/webp" || asset.mimeType === "image/avif") {
      if (staged.length > MAX_STILL_BYTES) {
        throw new OprindoError("payload_too_large", 0, "signed image exceeds 50 MiB");
      }
      const stagedError = assetError({ buffer: staged, mimeType: asset.mimeType }, this.extendedFormats);
      if (stagedError) throw stagedError;
    }
    const reordered = withActionsAssertionFirst(claim);
    // Locate the exact writable range before requesting a paid signature.
    const fragments = manifestStoreFragments(staged, asset.mimeType);
    if (fragments.length === 0) {
      throw new OprindoError("signing_failed", 502, "no manifest store in the signed asset");
    }
    let store = readManifestStore(staged, fragments);
    if (reordered) store = replaceInStore(store, claim, reordered);
    const position = store.indexOf(placeholder);
    if (position < 0 || store.indexOf(placeholder, position + 1) !== -1) {
      throw new OprindoError("signing_failed", 502, "missing or ambiguous COSE placeholder");
    }
    const cose = await signViaOprindo(reordered ?? claim);
    if (!signResponse) throw new OprindoError("signing_failed", 502, "signer was not invoked");
    if (cose.length !== RESERVE_SIZE) {
      throw new OprindoError(
        "signing_failed",
        502,
        `signing service returned ${cose.length}B, expected exactly ${RESERVE_SIZE}B`,
      );
    }

    cose.copy(store, position);
    const signed = writeManifestStore(staged, fragments, store, asset.mimeType);

    const r: SignResp = signResponse;
    const result = { buffer: signed, mimeType: asset.mimeType };
    if ((r.trust_state === "trusted" && r.timestamp_included !== true) ||
        !(await validateOutput(result, r.trust_state))) {
      throw new OprindoError("signing_failed", 502, "the completed manifest did not validate");
    }
    return {
      asset: result,
      trustState: r.trust_state,
      evidenceId: r.evidence_id,
      timestampIncluded: r.timestamp_included ?? false,
    };
  }

  /**
   * Verify locally (no network): parse and validate the embedded manifest.
   *
   * Runs with the C2PA Conformance Program CA and TSA trust lists loaded, so a
   * signing credential that chains to a listed root reads as trusted and
   * certificate validity is judged at the trusted timestamp rather than at
   * "now". Without them every third-party asset reads back untrusted, and
   * certificates that were valid when they signed read as expired.
   */
  async verify(asset: Asset): Promise<VerifyResult> {
    const error = assetError(asset, this.extendedFormats);
    if (error) {
      const code = error.code === "unsupported_format"
        ? "oprindo.unsupportedFormat" : "oprindo.assetUnreadable";
      return {
        manifestPresent: false,
        claimGenerator: null,
        assertions: [],
        validationStatus: [{ code, explanation: error.message }],
      };
    }
    // Reading untrusted media must not throw into the caller's pipeline:
    // verifying arbitrary third-party assets is what this method is for, and a
    // malformed manifest is a finding to report, not a crash. Reported under a
    // namespaced code so it cannot be mistaken for a C2PA specification status.
    let reader: Awaited<ReturnType<typeof Reader.fromAsset>> | null = null;
    try {
      reader = await readAsset({ buffer: asset.buffer, mimeType: asset.mimeType });
    } catch (err) {
      return {
        manifestPresent: true,
        claimGenerator: null,
        assertions: [],
        validationStatus: [
          { code: "oprindo.manifestUnreadable", explanation: (err as Error).message },
        ],
      };
    }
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
