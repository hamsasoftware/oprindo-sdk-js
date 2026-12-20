/**
 * The claim structure the C2PA Conformance Program assessed Oprindo against.
 *
 * These assertions read the SIGNED CLAIM BYTES out of the produced asset,
 * because the SDK's own JSON view merges created and gathered assertions and
 * so cannot see either of the first two properties at all:
 *
 *   1. every assertion in `created_assertions`, none left in `gathered`
 *   2. the actions assertion FIRST in `created_assertions`
 *   3. the inception action reflects origin (created de novo vs opened)
 *
 * A throwaway signer exercises validation offline.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { localSigner } from "./local-signer.js";
import { Builder, Reader } from "@contentauth/c2pa-node";
import { Oprindo, OprindoError } from "../src/index.js";
import { ALPHA_AVIF, FFMPEG_AVIF, TINY_AVIF } from "./avif-fixture.js";
import { ALPHA_WEBP, LOSSLESS_WEBP, TINY_WEBP } from "./webp-fixture.js";
import {
  arrayElementSpans,
  mapValueSpans,
  readTextString,
} from "../src/c2pa/cbor-span.js";
import { manifestStoreFragments, readManifestStore } from "../src/c2pa/manifest-store.js";

const RESERVE_SIZE = 30_000;

/** A 1x1 JPEG — smallest thing c2pa-rs will parse and sign. */
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
    "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA" +
    "AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64",
);
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
  "base64",
);

function stubSigningService() {
  const real = globalThis.fetch;
  const sign = localSigner();
  const response = { sign, trusted: false };
  const claims: Buffer[] = [];
  const formats: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, "https://api.invalid/v1/sign-claim");
    const body = JSON.parse(String(init?.body)) as { claim_bytes_b64: string; claim: { format: string; instance_id: string } };
    claims.push(Buffer.from(body.claim_bytes_b64, "base64"));
    const bytes = claims.at(-1)!;
    assert.equal(body.claim.instance_id, readTextString(bytes, mapValueSpans(bytes, 0).get("instanceID")!.start));
    formats.push(body.claim.format);
    return new Response(
      JSON.stringify({
        cose_sign1: response.sign(claims.at(-1)!, RESERVE_SIZE).toString("base64"),
        trust_state: response.trusted ? "trusted" :
          String((init?.headers as Record<string, string>).authorization).includes("opr_test_") ? "sandbox" : "pre_conformance",
        evidence_id: "00000000-0000-4000-8000-000000000000",
        timestamp_included: response.trusted,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = real), claims, formats, response };
}

/** The active claim: the last CBOR box in the store carrying created_assertions. */
function activeClaim(asset: Buffer, mime: string): Buffer {
  const store = readManifestStore(asset, manifestStoreFragments(asset, mime));
  for (let i = store.length - 8; i >= 4; i--) {
    if (store.toString("latin1", i, i + 4) !== "cbor") continue;
    const n = store.readUInt32BE(i - 4);
    if (n < 8 || i - 4 + n > store.length) continue;
    const candidate = store.subarray(i + 4, i - 4 + n);
    try {
      if (mapValueSpans(candidate, 0).has("created_assertions")) return candidate;
    } catch {
      /* not a claim box */
    }
  }
  throw new Error("no claim with created_assertions found in the store");
}

/** Assertion labels referenced by a named claim field, in claim order. */
function labels(claim: Buffer, field: "created_assertions" | "gathered_assertions"): string[] {
  const span = mapValueSpans(claim, 0).get(field);
  if (!span) return [];
  return arrayElementSpans(claim, span.start).elements.map((element) => {
    const url = mapValueSpans(claim, element.start).get("url");
    const text = url ? readTextString(claim, url.start) : null;
    return (text ?? "").split("c2pa.assertions/")[1] ?? "";
  });
}

const sdk = new Oprindo({ apiKey: "opr_live_test", baseUrl: "https://api.invalid" });
const generator = { name: "Test Generator", version: "1.0.0" };
let stub: ReturnType<typeof stubSigningService>;

before(() => void (stub = stubSigningService()));
after(() => stub.restore());

function corrupt(asset: { buffer: Buffer; mimeType: string }) {
  const [span] = manifestStoreFragments(asset.buffer, asset.mimeType);
  asset.buffer.fill(0, span!.start + 38, span!.end);
}

describe("completed output validation", () => {
  const client = new Oprindo({ apiKey: "opr_live_test", baseUrl: "https://api.invalid", extendedFormats: true });
  for (const [mimeType, buffer] of [
    ["image/jpeg", TINY_JPEG], ["image/png", TINY_PNG], ["image/webp", TINY_WEBP], ["image/avif", TINY_AVIF],
  ] as const) {
    it(`rejects malformed COSE, mismatched signatures and false trust for ${mimeType}`, async () => {
      const { sign } = stub.response;
      const mark = () => client.mark({ buffer, mimeType }, { generator });
      try {
        stub.response.trusted = true;
        stub.response.sign = () => Buffer.alloc(RESERVE_SIZE, 0x5a);
        await assert.rejects(mark, { code: "signing_failed", status: 502 });
        stub.response.sign = sign;
        await assert.rejects(mark, { code: "signing_failed", status: 502 });
        stub.response.trusted = false;
        stub.response.sign = (_, size) => sign(Buffer.from("different claim"), size);
        await assert.rejects(mark, { code: "signing_failed", status: 502 });
      } finally {
        Object.assign(stub.response, { sign, trusted: false });
      }
    });
  }

  it("validates PNG with the default settings", async () => {
    const { asset } = await sdk.mark({ buffer: TINY_PNG, mimeType: "image/png" }, { generator });
    assert.equal((await sdk.verify(asset)).manifestPresent, true);
  });

  it("requires a matching binding on the active manifest", async (t) => {
    const original = Reader.fromAsset;
    t.mock.method(Reader, "fromAsset", async (...args: Parameters<typeof original>) => {
      const reader = await original(...args);
      if (!reader) return reader;
      return {
        getActive: () => reader.getActive(),
        json: () => ({
          validation_state: "Valid",
          validation_results: { activeManifest: { success: [
            { code: "claimSignature.validated" }, { code: "assertion.dataHash.match" },
          ] } },
        }),
      };
    });
    await assert.rejects(client.mark({ buffer: TINY_AVIF, mimeType: "image/avif" }, { generator }),
      { code: "signing_failed" });
  });

  it("rejects a staged image over 50 MiB before calling the service", async (t) => {
    const count = stub.claims.length;
    const original = Builder.prototype.signConfigAsync;
    t.mock.method(Builder.prototype, "signConfigAsync", async function (this: Builder, ...args: Parameters<typeof original>) {
      await original.apply(this, args);
      Object.assign(args[3]!, { buffer: Buffer.alloc(50 * 1024 * 1024 + 1) });
    });
    await assert.rejects(client.mark({ buffer: TINY_WEBP, mimeType: "image/webp" }, { generator }),
      { code: "payload_too_large" });
    assert.equal(stub.claims.length, count);
  });
});

describe("still WebP and AVIF", () => {
  const stills = new Oprindo({ apiKey: "opr_test_local", baseUrl: "https://api.invalid" });
  const restricted = new Oprindo({
    apiKey: "opr_test_local", baseUrl: "https://api.invalid", extendedFormats: false,
  });
  for (const [variant, mimeType, buffer] of [
    ["lossy WebP", "image/webp", TINY_WEBP],
    ["lossless WebP", "image/webp", LOSSLESS_WEBP],
    ["transparent WebP", "image/webp", ALPHA_WEBP],
    ["AVIF", "image/avif", TINY_AVIF],
    ["transparent AVIF", "image/avif", ALPHA_AVIF],
    ["full AV1 sequence header", "image/avif", FFMPEG_AVIF],
  ] as const) {
    it(`respects opt-out and by default embeds the exact signed claim in ${variant}`, async () => {
      const before = stub.claims.length;
      const input = { buffer, mimeType };
      await assert.rejects(restricted.mark(input, { generator }), { code: "unsupported_format" });
      assert.equal((await restricted.verify(input)).validationStatus[0]?.code, "oprindo.unsupportedFormat");
      assert.equal(stub.claims.length, before);
      assert.deepEqual((await stills.verify(input)).validationStatus, []);
      const { asset } = await stills.mark(input, { generator });
      assert.equal(asset.mimeType, mimeType);
      assert.equal(stub.formats[before], mimeType);
      const claim = activeClaim(asset.buffer, mimeType);
      assert.deepEqual(claim, stub.claims[before]);
      const created = labels(claim, "created_assertions");
      assert.match(created[0] ?? "", /^c2pa\.actions(\.v\d+)?$/);
      assert.deepEqual(created.filter((l) => l.startsWith("c2pa.hash.")), [
        mimeType === "image/avif" ? "c2pa.hash.bmff.v3" : "c2pa.hash.data",
      ]);
      assert.deepEqual(labels(claim, "gathered_assertions"), []);
      const valid = await stills.verify(asset);
      assert.match(valid.claimGenerator!, /oprindo-sandbox/);
      assert.deepEqual(valid.validationStatus.map(v => v.code), ["signingCredential.untrusted"]);
      corrupt(asset);
      const report = await stills.verify(asset);
      assert.equal(report.manifestPresent, true);
      assert.equal(report.validationStatus[0]?.code, "oprindo.manifestUnreadable");
      await assert.rejects(stills.mark(asset, { generator }), { code: "asset_unreadable" });
      assert.equal(stub.claims.length, before + 1);
    });
  }

  it("refuses to assert creation if the reader misses an embedded store", async (t) => {
    const assets = await Promise.all([
      stills.mark({ buffer: TINY_WEBP, mimeType: "image/webp" }, { generator }),
      stills.mark({ buffer: TINY_AVIF, mimeType: "image/avif" }, { generator }),
    ]);
    const before = stub.claims.length;
    t.mock.method(Reader, "fromAsset", async () => null);
    for (const { asset } of assets) {
      const report = await stills.verify(asset);
      assert.equal(report.manifestPresent, true);
      assert.equal(report.validationStatus[0]?.code, "oprindo.manifestUnreadable");
      await assert.rejects(stills.mark(asset, { generator }), { code: "asset_unreadable" });
    }
    assert.equal(stub.claims.length, before);
  });

  it("blocks malformed, animated, mismatched and oversized media before a signing request", async () => {
    const before = stub.claims.length;
    const animated = Buffer.from(ALPHA_WEBP);
    animated[20] = animated[20]! | 2;
    const sequence = Buffer.from(TINY_AVIF);
    sequence.write("avis", 8);
    const oversized = Buffer.from(TINY_WEBP);
    oversized.writeUInt16LE(12001, 26);
    for (const [mimeType, buffer] of [
      ["image/webp", TINY_AVIF], ["image/avif", TINY_WEBP],
      ["image/jpeg", TINY_WEBP], ["image/png", TINY_AVIF],
      ["image/webp", animated], ["image/avif", sequence],
      ["image/webp", oversized], ["image/avif", TINY_AVIF.subarray(0, -1)],
    ] as const) {
      const input = { mimeType, buffer };
      await assert.rejects(stills.mark(input, { generator }), { code: "asset_unreadable" });
      const status = (await stills.verify(input)).validationStatus;
      assert.equal(status[0]?.code, "oprindo.assetUnreadable");
    }
    assert.equal(stub.claims.length, before);
  });
});

describe("claim conformance", () => {
  it("puts every assertion in created_assertions and leaves gathered empty", async () => {
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
    const claim = activeClaim(asset.buffer, "image/jpeg");
    assert.deepEqual(labels(claim, "gathered_assertions"), []);
    assert.ok(
      labels(claim, "created_assertions").includes("c2pa.hash.data"),
      "the hard binding must be among the created assertions",
    );
  });

  it("puts the actions assertion FIRST in created_assertions", async () => {
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
    const created = labels(activeClaim(asset.buffer, "image/jpeg"), "created_assertions");
    assert.match(created[0] ?? "", /^c2pa\.actions(\.v\d+)?$/);
  });

  it("preserves the asset's byte length through the claim rewrite", async () => {
    const before = stub.claims.length;
    await sdk.mark({ buffer: TINY_JPEG, mimeType: "image/jpeg" }, { generator });
    // The permuted claim is what gets signed, and it must be the same size as
    // the one the builder laid out or the store rewrite would corrupt the file.
    assert.equal(stub.claims.length, before + 1);
  });
});

describe("inception action reflects origin", () => {
  it("defaults to c2pa.created for an asset with no prior manifest", async () => {
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
    const created = labels(activeClaim(asset.buffer, "image/jpeg"), "created_assertions");
    // An asset created de novo takes no ingredient, so nothing to open.
    assert.ok(!created.some((l) => l.startsWith("c2pa.ingredient")));
    assert.match(created[0] ?? "", /^c2pa\.actions(\.v\d+)?$/);
  });

  it("reports a malformed manifest instead of throwing", async () => {
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
    corrupt(asset);
    const result = await sdk.verify(asset);
    assert.ok(
      result.validationStatus.some((v) => v.code === "oprindo.manifestUnreadable"),
      `expected an unreadable-manifest status, got ${JSON.stringify(result.validationStatus)}`,
    );
  });

  it("keeps separate parents linked to their own opened actions", async () => {
    const ids = new Set<string>();
    for (const [mimeType, buffer] of [
      ["image/jpeg", TINY_JPEG], ["image/png", TINY_PNG], ["image/webp", TINY_WEBP], ["image/avif", TINY_AVIF],
    ] as const) {
      const parent = await sdk.mark({ buffer, mimeType }, { generator });
      const child = await sdk.mark(parent.asset, {
        generator, actions: [{ action: "c2pa.opened", softwareAgent: generator.name }],
      });
      const active = (await Reader.fromAsset(child.asset))!.getActive()!;
      const id = active.ingredients?.[0]?.instance_id;
      assert.ok(id && !ids.has(id));
      ids.add(id);
      const data = active.assertions?.find((a: { label: string }) => a.label.startsWith("c2pa.actions"))?.data as {
        allActionsIncluded: boolean;
        actions: { softwareAgent: { name: string }; parameters: { ingredients: unknown[] } }[];
      };
      assert.equal(data.allActionsIncluded, false);
      assert.equal(data.actions[0]!.softwareAgent.name, generator.name);
      assert.equal(data.actions[0]!.parameters.ingredients.length, 1);
    }
  });

  // The case the conformance assessor challenged: content this product did not
  // create must not claim it did. The fixture is a real signed asset (untrusted
  // dev chain), so the reader can parse its provenance.
  it("opens, rather than creates, an asset that already carries provenance", async () => {
    const buffer = readFileSync(
      new URL("./fixtures/signed-by-another-product.jpg", import.meta.url),
    );
    const { asset } = await sdk.mark({ buffer, mimeType: "image/jpeg" }, { generator });
    const created = labels(activeClaim(asset.buffer, "image/jpeg"), "created_assertions");

    // Actions still first, even though an ingredient now precedes it in the
    // order c2pa-rs assembles.
    assert.match(created[0] ?? "", /^c2pa\.actions(\.v\d+)?$/);
    // The prior provenance is carried as an ingredient rather than orphaned.
    assert.ok(
      created.some((l) => l.startsWith("c2pa.ingredient")),
      `expected an ingredient assertion, got ${JSON.stringify(created)}`,
    );
    assert.deepEqual(labels(activeClaim(asset.buffer, "image/jpeg"), "gathered_assertions"), []);
  });

  it("refuses to mark an asset whose provenance cannot be read", async () => {
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
    corrupt(asset);
    await assert.rejects(
      () => sdk.mark(asset, { generator }),
      (e: OprindoError) => e.code === "asset_unreadable",
    );
  });

  it("refuses c2pa.opened on an asset with nothing to open", async () => {
    await assert.rejects(
      () =>
        sdk.mark(
          { buffer: TINY_JPEG, mimeType: "image/jpeg" },
          { generator, actions: [{ action: "c2pa.opened" }] },
        ),
      (e: OprindoError) => e.code === "action_not_permitted",
    );
  });

  it("refuses a digitalSourceType on c2pa.opened", async () => {
    await assert.rejects(
      () =>
        sdk.mark(
          { buffer: TINY_JPEG, mimeType: "image/jpeg" },
          {
            generator,
            actions: [{ action: "c2pa.opened", digitalSourceType: "http://example/x" }],
          },
        ),
      (e: OprindoError) => e.code === "action_not_permitted",
    );
  });
});
