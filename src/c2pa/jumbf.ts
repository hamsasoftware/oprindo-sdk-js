// Lightweight check of the outer C2PA JUMBF envelope. Leave manifest and
// assertion decoding to the SDK. The returned range is the only writable span.
const STORE_UUID = Buffer.from("6332706100110010800000aa00389b71", "hex");
type Span = { start: number; end: number };

function boxBody(b: Buffer, at: number, end: number, type: string): Span | null {
  if (at + 8 > end || b.toString("latin1", at + 4, at + 8) !== type) return null;
  let size = b.readUInt32BE(at);
  let start = at + 8;
  if (size === 1) {
    // An extended length with a nonzero high word cannot fit our input cap.
    if (at + 16 > end || b.readUInt32BE(at + 8) !== 0) return null;
    size = b.readUInt32BE(at + 12);
    start += 8;
  }
  return start <= at + size && at + size <= end ? { start, end: at + size } : null;
}

export function manifestSpan(
  b: Buffer,
  start: number,
  end: number,
  allowZeroPadding = false,
): Span | null {
  if (start < 0 || end > b.length) return null;
  const root = boxBody(b, start, end, "jumb");
  if (!root) return null;
  const desc = boxBody(b, root.start, root.end, "jumd");
  if (!desc || desc.start + 17 > desc.end) return null;
  if (!b.subarray(desc.start, desc.start + 16).equals(STORE_UUID)) return null;
  // BMFF §A.5.3 permits padding. Only accept zero-fill to avoid ambiguity
  // between padding and an additional, undeclared store.
  if (root.end !== end && !allowZeroPadding) return null;
  for (let i = root.end; i < end; i++) if (b[i] !== 0) return null;
  return { start, end: root.end };
}
