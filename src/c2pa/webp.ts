import { manifestSpan } from "./jumbf.js";

/**
 * Still WebP (RIFF, RFC 9649). Walk declared boundaries only. A payload such
 * as EXIF can itself contain a WebP thumbnail or the bytes "C2PA".
 */
type Dimensions = { width: number; height: number };
type Fragment = { start: number; end: number };
const MAX_CHUNKS = 1024;

export function isWebp(b: Buffer): boolean {
  return b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" &&
    b.toString("latin1", 8, 12) === "WEBP";
}

export function webpDimensions(b: Buffer): Dimensions | null {
  return parseWebp(b)?.dimensions ?? null;
}

export function webpFragments(b: Buffer): Fragment[] {
  const store = parseWebp(b)?.store;
  return store ? [store] : [];
}

function parseWebp(b: Buffer): { dimensions: Dimensions; store: Fragment | null } | null {
  if (!isWebp(b) || b.readUInt32LE(4) !== b.length - 8) return null;
  let canvas: Dimensions | null = null;
  let dimensions: Dimensions | null = null;
  let store: Fragment | null = null;
  let alpha = false;
  let chunks = 0;
  for (let at = 12; at < b.length;) {
    if (++chunks > MAX_CHUNKS || at + 8 > b.length) return null;
    const type = b.toString("latin1", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const start = at + 8;
    const end = start + size;
    const next = end + (size & 1);
    if (next > b.length || (next !== end && b[end] !== 0)) return null;

    switch (type) {
      case "VP8X":
        // The animation bit alone is sufficient to reject even a single frame.
        if (at !== 12 || size !== 10 || (b[start]! & 0x02) !== 0) return null;
        canvas = {
          width: 1 + b.readUIntLE(start + 4, 3),
          height: 1 + b.readUIntLE(start + 7, 3),
        };
        break;
      case "ANIM":
      case "ANMF":
        return null;
      case "ALPH": {
        if (!canvas || alpha || dimensions || size < 2) return null;
        // Only raw (one byte per pixel) and lossless-compressed alpha exist.
        const compression = b[start]! & 3;
        if (compression > 1 || (compression === 0 && size !== 1 + canvas.width * canvas.height)) {
          return null;
        }
        alpha = true;
        break;
      }
      case "VP8 ":
        if (dimensions || size <= 10) return null;
        // VP8 key frame, visible, supported version and start code. Upper
        // two bits of each dimension are scaling hints, not pixel counts.
        if ((b[start]! & 0x19) !== 0x10 || b.readUIntBE(start + 3, 3) !== 0x9d012a) return null;
        if ((b.readUIntLE(start, 3) >>> 5) >= size - 10) return null;
        dimensions = {
          width: b.readUInt16LE(start + 6) & 0x3fff,
          height: b.readUInt16LE(start + 8) & 0x3fff,
        };
        break;
      case "VP8L": {
        if (dimensions || alpha || size <= 5 || b[start] !== 0x2f) return null;
        const bits = b.readUInt32LE(start + 1);
        if (bits >>> 29) return null; // Only lossless bitstream version 0.
        dimensions = { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
        break;
      }
      case "C2PA":
        // C2PA §A.3.6 places a single manifest store last. Its RIFF length
        // excludes the pad byte, which must stay outside in-place rewrites.
        if (next !== b.length) return null;
        store = manifestSpan(b, start, end);
        if (!store) return null;
        break;
      default:
        if (at === 12) return null; // Neither simple image nor extended header.
    }
    at = next;
  }
  if (!dimensions || !dimensions.width || !dimensions.height) return null;
  // A small VP8X canvas must never hide a larger coded frame from the caps.
  if (canvas && (canvas.width !== dimensions.width || canvas.height !== dimensions.height)) {
    return null;
  }
  return { dimensions, store };
}
