/**
 * Minimal CBOR *span* walker — it never decodes values, it only measures where
 * each item starts and ends.
 *
 * That is deliberate. The one job here is to permute entries of the claim's
 * `created_assertions` array while keeping the claim byte-for-byte otherwise
 * identical, so the JUMBF box it lives in does not change size. Decoding and
 * re-encoding could not promise that: any encoder disagreement with c2pa-rs
 * (integer width, map key order, string form) would silently resize the claim
 * and corrupt the manifest store. Moving raw byte slices cannot.
 *
 * Definite-length items only, which is what c2pa-rs emits; anything else
 * throws rather than guessing.
 */

const MAJOR_UINT = 0;
const MAJOR_NINT = 1;
const MAJOR_BSTR = 2;
const MAJOR_TSTR = 3;
const MAJOR_ARRAY = 4;
const MAJOR_MAP = 5;
const MAJOR_TAG = 6;
const MAJOR_SIMPLE = 7;

export interface Head {
  /** Major type (0-7). */
  major: number;
  /** Argument: length for strings/arrays/maps, value for integers. */
  arg: number;
  /** Offset of the first byte after the head. */
  body: number;
}

/** Read an item's head at `offset`. */
export function readHead(buf: Buffer, offset: number): Head {
  if (offset >= buf.length) throw new Error("cbor-span: read past end");
  const initial = buf[offset]!;
  const major = initial >> 5;
  const ai = initial & 0x1f;
  if (ai < 24) return { major, arg: ai, body: offset + 1 };
  if (ai === 24) {
    if (offset + 2 > buf.length) throw new Error("cbor-span: truncated head");
    return { major, arg: buf[offset + 1]!, body: offset + 2 };
  }
  if (ai === 25) {
    if (offset + 3 > buf.length) throw new Error("cbor-span: truncated head");
    return { major, arg: buf.readUInt16BE(offset + 1), body: offset + 3 };
  }
  if (ai === 26) {
    if (offset + 5 > buf.length) throw new Error("cbor-span: truncated head");
    return { major, arg: buf.readUInt32BE(offset + 1), body: offset + 5 };
  }
  if (ai === 27) {
    if (offset + 9 > buf.length) throw new Error("cbor-span: truncated head");
    const big = buf.readBigUInt64BE(offset + 1);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cbor-span: argument too large");
    return { major, arg: Number(big), body: offset + 9 };
  }
  // 28-30 reserved, 31 indefinite length.
  throw new Error(`cbor-span: unsupported additional info ${ai}`);
}

/** Offset one past the end of the complete item starting at `offset`. */
export function itemEnd(buf: Buffer, offset: number): number {
  const { major, arg, body } = readHead(buf, offset);
  switch (major) {
    case MAJOR_UINT:
    case MAJOR_NINT:
      return body;
    case MAJOR_BSTR:
    case MAJOR_TSTR: {
      const end = body + arg;
      if (end > buf.length) throw new Error("cbor-span: string past end");
      return end;
    }
    case MAJOR_ARRAY: {
      let at = body;
      for (let i = 0; i < arg; i++) at = itemEnd(buf, at);
      return at;
    }
    case MAJOR_MAP: {
      let at = body;
      for (let i = 0; i < arg; i++) {
        at = itemEnd(buf, at); // key
        at = itemEnd(buf, at); // value
      }
      return at;
    }
    case MAJOR_TAG:
      return itemEnd(buf, body);
    case MAJOR_SIMPLE: {
      const ai = buf[offset]! & 0x1f;
      if (ai < 24 || ai === 24) return body;
      if (ai === 25) return body; // half float (arg already consumed 2 bytes)
      if (ai === 26) return body;
      if (ai === 27) return body;
      throw new Error(`cbor-span: unsupported simple value ${ai}`);
    }
    default:
      throw new Error(`cbor-span: unknown major type ${major}`);
  }
}

/** A text string read at `offset`, or null if the item there is not one. */
export function readTextString(buf: Buffer, offset: number): string | null {
  const { major, arg, body } = readHead(buf, offset);
  if (major !== MAJOR_TSTR) return null;
  return buf.toString("utf8", body, body + arg);
}

/**
 * Byte spans of a map's values, keyed by their text-string keys. Non-text keys
 * are skipped — the claim uses text keys throughout.
 */
export function mapValueSpans(
  buf: Buffer,
  offset: number,
): Map<string, { start: number; end: number }> {
  const { major, arg, body } = readHead(buf, offset);
  if (major !== MAJOR_MAP) throw new Error("cbor-span: expected a map");
  const spans = new Map<string, { start: number; end: number }>();
  let at = body;
  for (let i = 0; i < arg; i++) {
    const key = readTextString(buf, at);
    at = itemEnd(buf, at);
    const valueEnd = itemEnd(buf, at);
    if (key !== null) spans.set(key, { start: at, end: valueEnd });
    at = valueEnd;
  }
  return spans;
}

/** Byte spans of each element of the array at `offset`. */
export function arrayElementSpans(
  buf: Buffer,
  offset: number,
): { first: number; end: number; elements: { start: number; end: number }[] } {
  const { major, arg, body } = readHead(buf, offset);
  if (major !== MAJOR_ARRAY) throw new Error("cbor-span: expected an array");
  const elements: { start: number; end: number }[] = [];
  let at = body;
  for (let i = 0; i < arg; i++) {
    const end = itemEnd(buf, at);
    elements.push({ start: at, end });
    at = end;
  }
  return { first: body, end: at, elements };
}
