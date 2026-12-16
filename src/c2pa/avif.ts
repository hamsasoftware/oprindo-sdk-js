/**
 * Header-only AVIF guard. Support still AV1 image items with a single local
 * extent each, including a separate alpha plane. Reject tracks, animations,
 * derived grids and conflicting dimensions before passing data to the SDK.
 * All offsets are absolute. No search for box names inside arbitrary data.
 */
import { manifestSpan } from "./jumbf.js";

type Span = { start: number; end: number };
type Box = Span & { type: string };
type Size = { width: number; height: number };
const C2PA_UUID = Buffer.from("d8fec3d61b0e483c92975828877ec481", "hex");
const MANIFEST = Buffer.from("manifest\0", "latin1");

// Limits apply to each fixed-depth list. No recursion or unbounded item counts.
const MAX_BOXES = 256;
const MAX_ITEMS = 16;

function boxAt(b: Buffer, at: number, end: number): Box | null {
  if (at + 8 > end) return null;
  let size = b.readUInt32BE(at);
  const type = b.toString("latin1", at + 4, at + 8);
  let start = at + 8;
  if (size === 1) {
    // 64-bit size. A nonzero high word cannot fit in our input budget.
    if (at + 16 > end || b.readUInt32BE(at + 8) !== 0) return null;
    size = b.readUInt32BE(at + 12);
    start += 8;
  } else if (size === 0 && type === "mdat" && end === b.length) {
    size = end - at;
  }
  if (at + size < start || at + size > end) return null;
  return { type, start, end: at + size };
}

function boxes(b: Buffer, at: number, end: number): Box[] | null {
  const result: Box[] = [];
  while (at < end) {
    const box = boxAt(b, at, end);
    if (!box || result.length >= MAX_BOXES) return null;
    result.push(box);
    at = box.end;
  }
  return at === end ? result : null;
}

function only(list: Box[] | null, type: string): Box | null {
  const matches = list?.filter((box) => box.type === type);
  return matches?.length === 1 ? matches[0]! : null;
}

export function isAvif(b: Buffer): boolean {
  const ftyp = boxAt(b, 0, b.length);
  if (!ftyp || ftyp.type !== "ftyp") return false;
  const length = ftyp.end - ftyp.start;
  if (length < 12 || length > 256 || length % 4 !== 0) return false;
  let avif = false;
  for (let at = ftyp.start; at < ftyp.end; at += 4) {
    if (at === ftyp.start + 4) continue; // minor version isn't a brand
    const brand = b.toString("latin1", at, at + 4);
    if (brand === "avis" || brand === "msf1") return false;
    if (brand === "avif") avif = true;
  }
  return avif;
}

// Bounded cursor for variable-width item IDs and offsets. Failure propagates
// as a null result, including when an integer crosses the end of its box.
class Cursor {
  at: number;
  constructor(readonly b: Buffer, readonly box: Box) {
    this.at = box.start;
  }

  read(n: number): number {
    if (n === 0) return 0;
    if (this.at + n > this.box.end) throw new RangeError("short AVIF field");
    if (n === 8) {
      if (this.read(4) !== 0) throw new RangeError("oversized AVIF offset");
      return this.read(4);
    }
    this.at += n;
    return this.b.readUIntBE(this.at - n, n);
  }
}

// Every coded item must resolve to one contiguous AV1 stream in media data.
// Ensure a forged extent can never direct the guard at a metadata decoy.
function locations(b: Buffer, iloc: Box, media: Box[]): Map<number, Span> | null {
  const r = new Cursor(b, iloc);
  const version = r.read(1);
  if (version > 2 || r.read(3) !== 0) return null;
  const sizes = r.read(2);
  const offset = sizes >> 12, length = (sizes >> 8) & 15, base = (sizes >> 4) & 15;
  if ((sizes & 15) || ![offset, length, base].every((n) => n === 0 || n === 4 || n === 8)) return null;
  const idSize = version === 2 ? 4 : 2;
  const count = r.read(idSize);
  if (!count || count > MAX_ITEMS) return null;
  const items = new Map<number, Span>();
  for (let i = 0; i < count; i++) {
    const id = r.read(idSize);
    if (!id || items.has(id) || (version && r.read(2) !== 0) || r.read(2) !== 0) return null;
    const origin = r.read(base);
    if (r.read(2) !== 1) return null;
    const start = origin + r.read(offset);
    const end = start + r.read(length);
    if (start === end || !media.some((m) => m.start <= start && end <= m.end)) return null;
    items.set(id, { start, end });
  }
  return r.at === iloc.end ? items : null;
}

function codedItems(b: Buffer, info: Box, extents: Map<number, Span>): Map<number, Span> | null {
  const r = new Cursor(b, info);
  const version = r.read(1);
  if (version > 1 || r.read(3) !== 0 || r.read(version ? 4 : 2) !== extents.size) return null;
  const entries = boxes(b, r.at, info.end);
  if (entries?.length !== extents.size) return null;
  const coded = new Map<number, Span>();
  for (const entry of entries) {
    if (entry.type !== "infe") return null;
    const item = new Cursor(b, entry);
    const v = item.read(1);
    if ((v !== 2 && v !== 3) || item.read(3) > 1) return null;
    const id = item.read(v === 2 ? 2 : 4);
    const span = extents.get(id);
    if (!span || item.read(2) !== 0 || item.at + 5 > entry.end) return null;
    extents.delete(id);
    const type = b.toString("latin1", item.at, item.at + 4);
    if (type === "av01") coded.set(id, span);
    else if (type !== "Exif" && type !== "mime") return null;
  }
  return coded.size <= 2 ? coded : null;
}

// Parse the dimension prefix of an AV1 sequence header, without decoding pixels.
// Accept reduced still headers and single operating point, untimed full headers.
function sequenceMatches(b: Buffer, start: number, end: number, size: Size): boolean {
  let bit = start * 8;
  function bits(n: number): number {
    if (bit + n > end * 8) throw new RangeError("short AV1 sequence header");
    let value = 0;
    for (let i = 0; i < n; i++, bit++) value = value * 2 + ((b[bit >> 3]! >> (7 - (bit & 7))) & 1);
    return value;
  }
  if (bits(3) > 2) return false;
  const still = bits(1);
  if (bits(1)) {
    if (!still) return false;
    bits(5); // level
  } else {
    if (bits(7) !== 0) return false; // timing, initial display delay, extra operating points
    bits(12); // operating_point_idc
    if (bits(5) > 7) bits(1); // tier
  }
  const widthBits = bits(4) + 1, heightBits = bits(4) + 1;
  return bits(widthBits) + 1 === size.width && bits(heightBits) + 1 === size.height;
}

function stillFrame(b: Buffer, span: Span, size: Size): boolean {
  let at = span.start;
  let sequence = false, frame = false, splitFrame = false;
  for (let i = 0; at < span.end && i < MAX_BOXES; i++) {
    const header = b[at++]!;
    if ((header & 0x83) !== 2) return false; // sized AV1 OBU with reserved bits clear
    if (header & 4) at++; // extension
    let length = 0;
    for (let n = 0; ; n++) {
      if (n >= 8 || at >= span.end) return false;
      const byte = b[at++]!;
      length += (byte & 127) * 2 ** (n * 7);
      if (!(byte & 128)) break;
    }
    if (length > span.end - at) return false;
    const type = (header >> 3) & 15;
    if (type === 1) {
      if (sequence || !sequenceMatches(b, at, at + length, size)) return false;
      sequence = true;
    } else if (type === 3 || type === 6) {
      if (!sequence || frame || splitFrame || !length) return false;
      splitFrame = type === 3; // A frame header must be followed by tile data.
      frame = !splitFrame;
    } else if (type === 4) {
      if (!splitFrame || !length) return false;
      frame = true;
    } else if (![2, 5, 15].includes(type)) return false;
    at += length;
  }
  return at === span.end && frame;
}

function dimensions(b: Buffer, iprp: Box, coded: Map<number, Span>): Size | null {
  const children = boxes(b, iprp.start, iprp.end);
  const ipco = only(children, "ipco"), ipma = only(children, "ipma");
  if (!ipco || !ipma) return null;
  const props = boxes(b, ipco.start, ipco.end);
  if (!props) return null;
  let size: Size | null = null;
  for (const p of props) {
    if (p.type === "ispe") {
      if (p.end - p.start !== 12 || b.readUInt32BE(p.start) !== 0) return null;
      const width = b.readUInt32BE(p.start + 4), height = b.readUInt32BE(p.start + 8);
      if (!width || !height || (size && (size.width !== width || size.height !== height))) return null;
      size = { width, height };
    }
    // Extra configuration OBUs could carry a conflicting sequence header.
    if (p.type === "av1C" && (p.end - p.start !== 4 || b[p.start] !== 0x81)) return null;
  }
  if (!size) return null;
  const r = new Cursor(b, ipma);
  const version = r.read(1), flags = r.read(3), count = r.read(4);
  if (version > 1 || flags > 1 || count > MAX_ITEMS) return null;
  const seen = new Set<number>();
  for (let i = 0; i < count; i++) {
    const id = r.read(version ? 4 : 2);
    if (seen.has(id)) return null;
    seen.add(id);
    const associations = r.read(1);
    let ispe = 0, av1C = 0;
    for (let j = 0; j < associations; j++) {
      const index = flags ? r.read(2) & 0x7fff : r.read(1) & 0x7f;
      if (index > props.length) return null;
      if (props[index - 1]?.type === "ispe") ispe++;
      if (props[index - 1]?.type === "av1C") av1C++;
    }
    const span = coded.get(id);
    if (span && (ispe !== 1 || av1C !== 1 || !stillFrame(b, span, size))) return null;
  }
  return r.at === ipma.end && [...coded.keys()].every((id) => seen.has(id)) ? size : null;
}

function parse(b: Buffer): { size: Size; store: Span | null } | null {
  if (!isAvif(b)) return null;
  const top = boxes(b, 0, b.length);
  if (!top || !only(top, "ftyp") || top.some((x) => x.type === "moov" || x.type === "moof")) return null;
  const meta = only(top, "meta");
  if (!meta || meta.end < meta.start + 4 || b.readUInt32BE(meta.start) !== 0) return null;
  const children = boxes(b, meta.start + 4, meta.end);
  const handler = only(children, "hdlr");
  if (!handler || handler.start + 24 > handler.end ||
      b.toString("latin1", handler.start + 8, handler.start + 12) !== "pict") return null;
  const iloc = only(children, "iloc"), iinf = only(children, "iinf");
  const iprp = only(children, "iprp"), pitm = only(children, "pitm");
  if (!iloc || !iinf || !iprp || !pitm) return null;
  const media = top.filter((x) => x.type === "mdat");
  if (!media.length) return null;
  const extents = locations(b, iloc, media);
  const coded = extents && codedItems(b, iinf, extents);
  const primary = new Cursor(b, pitm);
  const version = primary.read(1);
  if (!coded || version > 1 || primary.read(3) || !coded.has(primary.read(version ? 4 : 2))) return null;
  if (primary.at !== pitm.end) return null;
  const size = dimensions(b, iprp, coded);
  if (!size) return null;

  let store: Span | null = null;
  for (const box of top) {
    if (box.type !== "uuid") continue;
    const { start, end } = box;
    if (start + 16 > end) return null;
    if (!b.subarray(start, start + 16).equals(C2PA_UUID)) continue;
    // C2PA FullBox, NUL-terminated purpose, 64-bit auxiliary offset, JUMBF.
    const at = start + 20 + MANIFEST.length + 8;
    if (store || start > media[0]!.start || at > end || b.readUInt32BE(start + 16) !== 0) return null;
    if (!b.subarray(start + 20, at - 8).equals(MANIFEST)) return null;
    // No auxiliary boxes are supported, so there cannot be an offset to one.
    if (b.readBigUInt64BE(at - 8) !== 0n) return null;
    store = manifestSpan(b, at, end, true);
    if (!store) return null;
  }
  return { size, store };
}

function inspect(b: Buffer) {
  try {
    return parse(b);
  } catch (err) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

export function avifDimensions(b: Buffer): Size | null {
  return inspect(b)?.size ?? null;
}

export function avifFragments(b: Buffer): Span[] {
  const store = inspect(b)?.store;
  return store ? [store] : [];
}
