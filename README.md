# @oprindo/sdk

TypeScript SDK for [Oprindo](https://oprindo.com) — C2PA signing identity and
implementation evidence for generative-AI providers.

## Your content stays local

`mark()` assembles and embeds the C2PA manifest **on your machine** using the c2pa
native library. The only thing transmitted to Oprindo is the claim — kilobytes of
metadata and hashes. **Your media bytes never leave your process in this mode.**

## Install

[Download oprindo-sdk-1.1.0.tgz](https://github.com/hamsasoftware/oprindo-sdk-js/releases/download/v1.1.0/oprindo-sdk-1.1.0.tgz) into your project directory.
You can verify the file against the [release checksum](https://github.com/hamsasoftware/oprindo-sdk-js/releases/download/v1.1.0/SHA256SUMS).
Run the following command from that directory.

```sh
npm install ./oprindo-sdk-1.1.0.tgz
```

## Mark

```ts
import { Oprindo } from "@oprindo/sdk";
import { readFile, writeFile } from "node:fs/promises";

const oprindo = new Oprindo({ apiKey: process.env.OPRINDO_API_KEY! });

const buffer = await readFile("generated.jpg");
const result = await oprindo.mark(
  { buffer, mimeType: "image/jpeg" },
  { generator: { name: "YourProduct", version: "1.0.0" } },
);

await writeFile("generated.marked.jpg", result.asset.buffer);
console.log(result.trustState, result.evidenceId);
```

Every signature carries an explicit trust state (`sandbox`, `pre_conformance`, or
`trusted`) — the SDK and API never blur them. Sandbox (test-key) signatures carry a
visible sandbox marker in the manifest's generator info.

### Still WebP and AVIF

Version 1.1.0 enables all four formats by default. Use `extendedFormats: false`
to limit a client to JPEG and PNG. To try the new formats with a sandbox key,
save this as `mark.mjs` and run `node mark.mjs`.

```js
import { Oprindo } from "@oprindo/sdk";
import { readFile, writeFile } from "node:fs/promises";

const apiKey = process.env.OPRINDO_API_KEY;
if (!apiKey?.startsWith("opr_test_")) throw new Error("Set a sandbox API key");
const client = new Oprindo({ apiKey });
for (const ext of ["webp", "avif"]) {
  const buffer = await readFile(`sample.${ext}`);
  const result = await client.mark(
    { buffer, mimeType: `image/${ext}` },
    { generator: { name: "Sandbox demo", version: "1.0.0" } },
  );
  if (result.trustState !== "sandbox") throw new Error("Expected a sandbox result");
  const report = await client.verify(result.asset);
  console.log(ext, report.manifestPresent, report.validationStatus);
  await writeFile(`sample.marked.${ext}`, result.asset.buffer);
}
```

The SDK accepts
lossy, lossless and transparent WebP and single-frame AVIF with one local
extent per image item and optional alpha. It excludes animations, AVIF
grids, sequences and auxiliary Merkle boxes. Inputs and signed files must fit
within 50 MiB, 12,000 pixels per side and 50 megapixels. The SDK checks the
size with the manifest in place before requesting a signature. If the result
would exceed 50 MiB, marking fails with `payload_too_large`.

Check `validationStatus` even when `manifestPresent` is false.
A disabled format yields
`oprindo.unsupportedFormat` and a failed header check yields
`oprindo.assetUnreadable`.

### Provenance actions

Omit `actions` and the SDK inspects the asset and picks the correct inception
action:

| Input | Action asserted |
| --- | --- |
| No prior manifest | `c2pa.created` + `digitalSourceType: trainedAlgorithmicMedia` |
| Already carries provenance | `c2pa.opened`, with the prior manifest referenced as a `parentOf` ingredient |

This matters for conformance. C2PA requires the inception action to reflect
origin: asserting `c2pa.created` over content that arrived with a manifest
claims an origin you cannot vouch for. Accordingly:

- `c2pa.created` on an asset that already carries provenance is **refused**.
- `c2pa.opened` must not carry a `digitalSourceType` — the origin of content you
  opened is the parent manifest's to state — and is refused if there is nothing
  to open.
- An asset whose existing provenance cannot be read is **refused rather than
  marked**, because "unreadable" is not "absent".

## Verify

```ts
const report = await oprindo.verify({ buffer, mimeType: "image/jpeg" });
// { manifestPresent, claimGenerator, assertions, validationStatus }
```

Verification runs locally. No bytes are transmitted. The C2PA Conformance
Program CA and TSA trust lists are loaded, so a credential chaining to a listed
root reads as trusted and certificate validity is judged at the trusted
timestamp rather than at "now". A manifest that cannot be parsed is reported as
an `oprindo.manifestUnreadable` validation status rather than thrown, so
verifying untrusted third-party media cannot crash your pipeline.

## Conformance

The hosted Oprindo 1.1.0 service is listed as a Generator Product at Assurance
Level 1 in the [C2PA Conforming Products List](https://spec.c2pa.org/conformance-explorer/)
under record `01a28171-10ad-729f-9d5f-7336a9b94b80`. The assessment covers generation
and validation of embedded credentials in JPEG, PNG, still WebP and single-image
AVIF. It applies to the hosted backend. This SDK has no separate certification.

For content-local marking the SDK applies the following controls.

- every assertion in the claim's `created_assertions`, with `gathered_assertions`
  empty;
- the actions assertion **first** in `created_assertions`;
- CA and TSA trust lists loaded on the validation and ingredient-ingestion paths;
- an inception action that reflects origin.

The second of those is not reachable through c2pa-rs configuration — it
assembles claims in a fixed order that never puts actions first when a claim
thumbnail or ingredient is present. The SDK therefore permutes the claim between
building and signing, moving raw CBOR byte slices so the claim keeps its exact
length. See `src/c2pa/claim-order.ts`.

## Evidence

```ts
const { records } = await oprindo.evidence({ from: "2026-08-01" });
```

Returns your append-only implementation-evidence records — each marking event, hash-
chained and mapped to EU Transparency Code Section 1 measures.

## Scope

This SDK helps you implement and evidence Article 50 marking measures. Compliance
depends on your complete implementation and circumstances. Nothing here is legal
advice.

## License

Apache-2.0
