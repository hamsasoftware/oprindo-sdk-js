/**
 * c2pa-rs settings for the content-local signing path.
 *
 * These are the settings the C2PA Conformance Program assessment turned on.
 * Stock c2pa-rs defaults produce a manifest that is structurally valid but
 * nonconformant in two ways this file fixes, plus a third (assertion ORDER)
 * that no setting can reach — see claim-order.ts.
 */
import { C2PA_TRUST_LIST, C2PA_TSA_TRUST_LIST } from "./trust-lists.js";

/**
 * Every assertion label this SDK can emit. c2pa-rs puts only the hard binding
 * in the claim's `created_assertions` and everything else in
 * `gathered_assertions`; the Conformance Program requires the whole set to sit
 * in `created_assertions`, because all of it is payload the generator signs.
 * `builder.created_assertion_labels` is the knob that moves them
 * (c2pa-rs 0.90.1, src/settings/builder.rs).
 *
 * Labels are matched as written, so BOTH the family and the versioned form
 * have to be listed — a v2 claim references `c2pa.actions.v2`, not
 * `c2pa.actions`. Anything omitted here silently falls back to
 * `gathered_assertions` with no error.
 */
export const CREATED_ASSERTION_LABELS = [
  "c2pa.actions",
  "c2pa.actions.v2",
  "c2pa.hash.data",
  "c2pa.hash.boxes",
  "c2pa.hash.bmff.v3",
  "c2pa.thumbnail.claim",
  "c2pa.thumbnail.claim.jpeg",
  "c2pa.thumbnail.claim.png",
  "c2pa.ingredient",
  "c2pa.ingredient.v2",
  "c2pa.ingredient.v3",
  "c2pa.thumbnail.ingredient",
];

/**
 * Trust configuration — governs the verdict reported on assets being INGESTED,
 * both when verifying directly and when recording an ingredient's validation
 * results into a manifest being signed.
 *
 * Without trust anchors c2pa-rs cannot chain a signing certificate to
 * anything, so every third-party asset reads back `signingCredential.untrusted`,
 * and a certificate that was valid when it signed reads
 * `signingCredential.expired` — validity is judged at "now" rather than at the
 * trusted timestamp.
 *
 * c2pa-rs 0.90.1 keeps ONE trust-anchor pool for both claim-signing and
 * time-stamping certificates; there is no separate TSA section, and unknown
 * settings keys are ignored rather than rejected, so inventing one would look
 * like it worked while doing nothing. Both lists go into `trust_anchors`.
 */
const TRUST_SETTINGS = {
  trust: {
    verify_trust_list: true,
    trust_anchors: `${C2PA_TRUST_LIST}\n${C2PA_TSA_TRUST_LIST}`,
  },
  verify: {
    remote_manifest_fetch: false,
    verify_trust: true,
    verify_timestamp_trust: true,
  },
};

/** Verification path: trust configuration only. */
export const READER_SETTINGS = JSON.stringify(TRUST_SETTINGS);

/**
 * Signing path. Carries the trust anchors too, because an ingredient's
 * validation results are captured while the builder ingests it — without them,
 * ingested provenance would be recorded as untrusted in assets we sign.
 *
 * `verify_after_sign` is off because signing is a two-pass operation: the first
 * pass embeds a placeholder where the COSE will go, and verifying a signature
 * that has not been made yet would fail.
 */
export const BUILDER_SETTINGS = JSON.stringify({
  ...TRUST_SETTINGS,
  builder: { created_assertion_labels: CREATED_ASSERTION_LABELS },
  verify: { ...TRUST_SETTINGS.verify, verify_after_sign: false },
});
