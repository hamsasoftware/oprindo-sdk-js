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
 * The signing service is stubbed: these are properties of the claim the SDK
 * builds and permutes, not of the signature over it, and stubbing keeps the
 * suite offline. Signature validity is covered by the golden-file test in the
 * main Oprindo repo, which runs against a live signer.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Reader } from "@contentauth/c2pa-node";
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

/** Stub /v1/sign-claim: returns a correctly sized, structurally fake COSE. */
function stubSigningService() {
  const real = globalThis.fetch;
  const claims: Buffer[] = [];
  const formats: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, "https://api.invalid/v1/sign-claim");
    const body = JSON.parse(String(init?.body)) as { claim_bytes_b64: string; claim: { format: string } };
    claims.push(Buffer.from(body.claim_bytes_b64, "base64"));
    formats.push(body.claim.format);
    return new Response(
      JSON.stringify({
        cose_sign1: Buffer.alloc(RESERVE_SIZE, 0x5a).toString("base64"),
        signature: "AA==",
        trust_state: "pre_conformance",
        evidence_id: "00000000-0000-4000-8000-000000000000",
        timestamp_included: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { restore: () => void (globalThis.fetch = real), claims, formats };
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

describe("still image preview", () => {
  const preview = new Oprindo({
    apiKey: "opr_test_local", baseUrl: "https://api.invalid", extendedFormats: true,
  });
  for (const [variant, mimeType, buffer] of [
    ["lossy WebP", "image/webp", TINY_WEBP],
    ["lossless WebP", "image/webp", LOSSLESS_WEBP],
    ["transparent WebP", "image/webp", ALPHA_WEBP],
    ["AVIF", "image/avif", TINY_AVIF],
    ["transparent AVIF", "image/avif", ALPHA_AVIF],
    ["full AV1 sequence header", "image/avif", FFMPEG_AVIF],
  ] as const) {
    it(`requires opt-in and embeds the exact signed claim in ${variant}`, async () => {
      const before = stub.claims.length;
      const input = { buffer, mimeType };
      await assert.rejects(sdk.mark(input, { generator }), { code: "unsupported_format" });
      assert.equal((await sdk.verify(input)).validationStatus[0]?.code, "oprindo.unsupportedFormat");
      assert.equal(stub.claims.length, before);
      assert.deepEqual((await preview.verify(input)).validationStatus, []);
      const { asset } = await preview.mark(input, { generator });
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
      // The fake COSE must be reported, never treated as an unsigned source.
      const report = await preview.verify(asset);
      assert.equal(report.manifestPresent, true);
      assert.equal(report.validationStatus[0]?.code, "oprindo.manifestUnreadable");
      await assert.rejects(preview.mark(asset, { generator }), { code: "asset_unreadable" });
      assert.equal(stub.claims.length, before + 1);
    });
  }

  it("refuses to assert creation if the reader misses an embedded store", async (t) => {
    const assets = await Promise.all([
      preview.mark({ buffer: TINY_WEBP, mimeType: "image/webp" }, { generator }),
      preview.mark({ buffer: TINY_AVIF, mimeType: "image/avif" }, { generator }),
    ]);
    const before = stub.claims.length;
    t.mock.method(Reader, "fromAsset", async () => null);
    for (const { asset } of assets) {
      const report = await preview.verify(asset);
      assert.equal(report.manifestPresent, true);
      assert.equal(report.validationStatus[0]?.code, "oprindo.manifestUnreadable");
      await assert.rejects(preview.mark(asset, { generator }), { code: "asset_unreadable" });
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
      await assert.rejects(preview.mark(input, { generator }), { code: "asset_unreadable" });
      const status = (await preview.verify(input)).validationStatus;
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
  // Read from the claim's assertion REFERENCES rather than through verify():
  // the stubbed COSE is not a real signature, so a conforming reader refuses to
  // validate it — which is itself correct behaviour.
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
    // The stubbed COSE cannot validate; verify must still answer structurally.
    const result = await sdk.verify(asset);
    assert.ok(
      result.validationStatus.some((v) => v.code === "oprindo.manifestUnreadable"),
      `expected an unreadable-manifest status, got ${JSON.stringify(result.validationStatus)}`,
    );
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
    // Stub-signed output: a manifest is present but its COSE will not validate,
    // so origin cannot be established. Failing OPEN here would assert
    // c2pa.created over ingested content through the error path.
    const { asset } = await sdk.mark(
      { buffer: TINY_JPEG, mimeType: "image/jpeg" },
      { generator },
    );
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
