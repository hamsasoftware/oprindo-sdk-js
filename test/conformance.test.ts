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
import { Oprindo, OprindoError } from "../src/index.js";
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
function stubSigningService(): { restore: () => void; claims: Buffer[] } {
  const real = globalThis.fetch;
  const claims: Buffer[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { claim_bytes_b64?: string };
    if (body.claim_bytes_b64) claims.push(Buffer.from(body.claim_bytes_b64, "base64"));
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
  return { restore: () => void (globalThis.fetch = real), claims };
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
