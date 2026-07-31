/**
 * Puts the actions assertion first in the claim's `created_assertions`.
 *
 * The C2PA Conformance Program requires the actions assertion to be the first
 * entry. c2pa-rs 0.90.1 assembles a claim in a fixed order — claim thumbnail,
 * ingredient thumbnails, ingredients, manifest-definition assertions, hard
 * binding — which puts actions fourth whenever an ingredient is present, and
 * second whenever a claim thumbnail is. Nothing in the settings or the Builder
 * API changes that order (verified against 0.90.1, the core bundled by both
 * c2pa-node 0.7.0 and 0.8.0), so the claim is permuted after the SDK builds it
 * and before it is signed.
 *
 * The permutation moves raw CBOR byte slices, so the claim keeps exactly its
 * original length and the JUMBF box holding it does not have to be resized.
 */
import { arrayElementSpans, mapValueSpans, readTextString } from "./cbor-span.js";

/** The assertion whose reference must come first. */
const ACTIONS_LABEL = "c2pa.actions";

/**
 * The label an assertion reference points at, e.g.
 * `self#jumbf=c2pa.assertions/c2pa.actions.v2` → `c2pa.actions`. Multi-instance
 * (`__1`) and assertion-version (`.v2`) suffixes are stripped: they name the
 * same assertion family.
 */
function referencedLabel(url: string): string {
  const tail = url.split("c2pa.assertions/")[1];
  if (tail === undefined) return "";
  return tail.replace(/__\d+$/, "").replace(/\.v\d+$/, "");
}

/** Byte spans of a claim's `created_assertions` entries, in claim order. */
function createdAssertionSpans(claim: Buffer) {
  const claimFields = mapValueSpans(claim, 0);
  const created = claimFields.get("created_assertions");
  if (!created) return null;
  return arrayElementSpans(claim, created.start);
}

/** Index of the entry referencing the actions assertion, or -1. */
function indexOfActions(claim: Buffer, elements: { start: number }[]): number {
  return elements.findIndex((element) => {
    const url = mapValueSpans(claim, element.start).get("url");
    if (!url) return false;
    const text = readTextString(claim, url.start);
    return text !== null && referencedLabel(text) === ACTIONS_LABEL;
  });
}

/**
 * Rewrite `claim` with the actions assertion moved to the front of
 * `created_assertions`, preserving the relative order of everything else.
 *
 * Returns null when no rewrite is needed or possible — no
 * `created_assertions`, no actions reference, or it is already first — so the
 * caller can take the cheaper single-pass signing path.
 *
 * @throws if the rewrite would change the claim's length, which must never
 *         happen and would corrupt the manifest store if it did.
 */
export function withActionsAssertionFirst(claim: Buffer): Buffer | null {
  const array = createdAssertionSpans(claim);
  if (!array || array.elements.length < 2) return null;

  const actionsAt = indexOfActions(claim, array.elements);
  if (actionsAt <= 0) return null;

  const slice = (span: { start: number; end: number }) => claim.subarray(span.start, span.end);
  const reordered = [
    array.elements[actionsAt]!,
    ...array.elements.filter((_, i) => i !== actionsAt),
  ];

  const rewritten = Buffer.concat([
    claim.subarray(0, array.first), // everything up to the first entry
    ...reordered.map(slice), // the entries, actions first
    claim.subarray(array.end), // everything after the array
  ]);

  if (rewritten.length !== claim.length) {
    throw new Error(
      `claim-order: rewrite changed claim length ${claim.length} → ${rewritten.length}`,
    );
  }
  return rewritten;
}
