# @oprindo/sdk

TypeScript SDK for [Oprindo](https://oprindo.com) — C2PA signing identity and
implementation evidence for generative-AI providers.

## Your content stays local

`mark()` assembles and embeds the C2PA manifest **on your machine** using the c2pa
native library. The only thing transmitted to Oprindo is the claim — kilobytes of
metadata and hashes. **Your media bytes never leave your process in this mode.**

## Install

```sh
npm install @oprindo/sdk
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

## Verify

```ts
const report = await oprindo.verify({ buffer, mimeType: "image/jpeg" });
// { manifestPresent, claimGenerator, assertions, validationStatus }
```

Verification runs locally. No bytes are transmitted.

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
