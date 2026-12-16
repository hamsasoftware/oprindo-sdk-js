/**
 * Reading and rewriting the JUMBF manifest store *in place* inside a signed
 * asset, without changing any byte count.
 *
 * Needed because the claim has to be permuted and re-signed after the SDK has
 * already written the asset (see claim-order.ts). The store is not a
 * contiguous run of bytes: a JPEG splits it across APP11 segments, each of
 * which repeats an 8-byte LBox/TBox header that belongs to the carriage, not
 * to the store. Searching the raw asset for a byte pattern therefore misses
 * anything that straddles a segment boundary — which a 30 KB signature
 * routinely does. Everything here works on the *logical* store: fragments are
 * concatenated, edited, then written back to the exact same byte positions.
 *
 * Only same-length rewrites are supported, which is all the caller needs and
 * keeps every JUMBF box length, segment length and file offset valid.
 */

import { avifFragments } from "./avif.js";
import { webpFragments } from "./webp.js";

/** A run of store bytes and where it lives in the asset. */
export type StoreFragment = { start: number; end: number };

const JPEG_SOI = 0xd8;
const JPEG_SOS = 0xda;
const JPEG_APP11 = 0xeb;
/** APP11 header: Le(2) CI(2) En(2) Z(4) — the fragment payload follows. */
const APP11_HEADER = 8;
/** Every APP11 fragment repeats LBox(4) + TBox(4); only the first is store. */
const JUMBF_BOX_HEADER = 8;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_C2PA_CHUNK = "caBX";

/**
 * Where the manifest store lives inside the asset, in store order.
 * Empty when the asset carries no store.
 */
export function manifestStoreFragments(asset: Buffer, mimeType: string): StoreFragment[] {
  if (mimeType === "image/jpeg") return jpegFragments(asset);
  if (mimeType === "image/png") return pngFragments(asset);
  if (mimeType === "image/webp") return webpFragments(asset);
  if (mimeType === "image/avif") return avifFragments(asset);
  throw new Error(`manifest-store: unsupported media type ${mimeType}`);
}

function jpegFragments(asset: Buffer): StoreFragment[] {
  const fragments: StoreFragment[] = [];
  let at = 2; // skip SOI
  while (at + 4 <= asset.length) {
    if (asset[at] !== 0xff) break;
    const marker = asset[at + 1]!;
    // Standalone markers carry no length.
    if (marker === JPEG_SOI || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    if (marker === JPEG_SOS) break; // entropy-coded data follows; no more segments
    const length = asset.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > asset.length) break;
    if (marker === JPEG_APP11 && asset.toString("latin1", at + 4, at + 6) === "JP") {
      // Packet sequence number Z is 1-based; continuation fragments repeat the
      // JUMBF box header, which is carriage rather than store content.
      const sequence = asset.readUInt32BE(at + 8);
      const skip = APP11_HEADER + (sequence === 1 ? 0 : JUMBF_BOX_HEADER);
      fragments.push({ start: at + 4 + skip, end: at + 2 + length });
    }
    at += 2 + length;
  }
  return fragments;
}

function pngFragments(asset: Buffer): StoreFragment[] {
  if (!asset.subarray(0, 8).equals(PNG_SIGNATURE)) return [];
  const fragments: StoreFragment[] = [];
  let at = 8;
  while (at + 12 <= asset.length) {
    const length = asset.readUInt32BE(at);
    const type = asset.toString("latin1", at + 4, at + 8);
    const dataStart = at + 8;
    if (dataStart + length + 4 > asset.length) break;
    if (type === PNG_C2PA_CHUNK) fragments.push({ start: dataStart, end: dataStart + length });
    if (type === "IEND") break;
    at = dataStart + length + 4; // + CRC
  }
  return fragments;
}

/** The logical manifest store: every fragment concatenated, in order. */
export function readManifestStore(asset: Buffer, fragments: StoreFragment[]): Buffer {
  return Buffer.concat(fragments.map((f) => asset.subarray(f.start, f.end)));
}

/**
 * Write `store` back over the fragments it came from and return the new asset.
 * PNG chunk CRCs are recomputed; JPEG segments need no checksum.
 *
 * @throws if `store` is not exactly the size of the fragments it must fill.
 */
export function writeManifestStore(
  asset: Buffer,
  fragments: StoreFragment[],
  store: Buffer,
  mimeType: string,
): Buffer {
  const capacity = fragments.reduce((sum, f) => sum + (f.end - f.start), 0);
  if (store.length !== capacity) {
    throw new Error(
      `manifest-store: store is ${store.length}B but its fragments hold ${capacity}B`,
    );
  }
  const out = Buffer.from(asset);
  let cursor = 0;
  for (const fragment of fragments) {
    const size = fragment.end - fragment.start;
    store.copy(out, fragment.start, cursor, cursor + size);
    cursor += size;
  }
  if (mimeType === "image/png") repairPngCrcs(out, fragments);
  return out;
}

/** Recompute the CRC of every PNG chunk a fragment sits in. */
function repairPngCrcs(asset: Buffer, fragments: StoreFragment[]): void {
  for (const fragment of fragments) {
    // The chunk's type field is the 4 bytes immediately before its data.
    const typeStart = fragment.start - 4;
    const crc = crc32(asset.subarray(typeStart, fragment.end));
    asset.writeUInt32BE(crc, fragment.end);
  }
}

let crcTable: Uint32Array | null = null;

function crc32(bytes: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Replace one exact byte sequence in the store with another of the same
 * length. The needle must occur exactly once: the caller relies on hitting the
 * claim box or the signature box and nothing else.
 */
export function replaceInStore(store: Buffer, find: Buffer, replace: Buffer): Buffer {
  if (find.length !== replace.length) {
    throw new Error(
      `manifest-store: replacement is ${replace.length}B, needle is ${find.length}B`,
    );
  }
  const at = store.indexOf(find);
  if (at === -1) throw new Error("manifest-store: sequence to replace not found in store");
  if (store.indexOf(find, at + 1) !== -1) {
    throw new Error("manifest-store: sequence to replace is ambiguous (occurs more than once)");
  }
  const out = Buffer.from(store);
  replace.copy(out, at);
  return out;
}
