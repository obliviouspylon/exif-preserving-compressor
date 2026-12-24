// ---------------------------------
// WEBP FILES
// ---------------------------------
// Reads and builds the container of a WebP: a RIFF file with chunks. The
// browser only encodes the picture. Everything else in the original, such as
// the colour profile, EXIF and XMP, is copied over byte for byte.
//
// Browsers may or may not turn a WebP by its EXIF orientation. So the picture
// is decoded without the EXIF block, stays stored the way it was, and keeps
// its orientation tag.
//
// Pure functions on Uint8Arrays, so Node tests run the same code.

const IMAGE = new Set(['ALPH', 'VP8 ', 'VP8L']);
const ANIMATION = new Set(['ANIM', 'ANMF']);
const FLAGS = { ICCP: 0x20, EXIF: 0x08, 'XMP ': 0x04 };
const FLAG_ALPHA = 0x10;
const FLAG_ANIMATED = 0x02;

const bytesOf = text => Uint8Array.from(text, c => c.charCodeAt(0));
const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const u24 = v => Uint8Array.of(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff);
const readU24 = (d, at) => d[at] | (d[at + 1] << 8) | (d[at + 2] << 16);

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export const isWebp = bytes => bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP';

// Where the RIFF file ends. Anything after it is not part of the WebP.
const riffEnd = bytes => {
  const size = 8 + viewOf(bytes).getUint32(4, true);
  return Math.min(size + (size & 1), bytes.length);
};

// The chunks as { fourcc, data }. Throws on a chunk that is cut off.
export function readChunks(bytes) {
  if (!isWebp(bytes)) throw new Error('The file is not a WebP');
  const view = viewOf(bytes);
  if (8 + view.getUint32(4, true) > bytes.length) throw new Error('The WebP is cut off');
  const end = riffEnd(bytes);
  const out = [];
  let i = 12;
  while (i + 8 <= end) {
    const fourcc = ascii(bytes, i, i + 4);
    const size = view.getUint32(i + 4, true);
    if (i + 8 + size > end) throw new Error(`WebP chunk ${fourcc} is cut off`);
    out.push({ fourcc, data: bytes.subarray(i + 8, i + 8 + size) });
    i += 8 + size + (size & 1);
  }
  return out;
}

// Size in pixels and whether there is transparency.
function geometry(chunks) {
  const find = f => chunks.find(c => c.fourcc === f)?.data;
  const vp8x = find('VP8X');
  if (vp8x) return { width: readU24(vp8x, 4) + 1, height: readU24(vp8x, 7) + 1, alpha: (vp8x[0] & FLAG_ALPHA) !== 0 };
  const lossy = find('VP8 ');
  if (lossy) return { width: (lossy[6] | (lossy[7] << 8)) & 0x3fff, height: (lossy[8] | (lossy[9] << 8)) & 0x3fff, alpha: false };
  const lossless = find('VP8L');
  if (lossless) {
    const bits = viewOf(lossless).getUint32(1, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alpha: ((bits >>> 28) & 1) === 1 };
  }
  throw new Error('The WebP has no picture');
}

// { width, height, alpha, animated, lossless }.
export function readInfo(bytes) {
  const chunks = readChunks(bytes);
  const flags = chunks.find(c => c.fourcc === 'VP8X')?.data[0] ?? 0;
  return {
    ...geometry(chunks),
    animated: (flags & FLAG_ANIMATED) !== 0 || chunks.some(c => ANIMATION.has(c.fourcc)),
    lossless: chunks.some(c => c.fourcc === 'VP8L'),
  };
}

export const ANIMATED_REASON = 'Animated WebP: re-encoding would keep only the first frame, so the file is left as it is';

function chunk(fourcc, data) {
  const head = new Uint8Array(8);
  head.set(bytesOf(fourcc));
  viewOf(head).setUint32(4, data.length, true);
  return concat([head, data, new Uint8Array(data.length & 1)]);
}

// Everything in a WebP that is not the picture.
const extras = chunks => chunks.filter(c => c.fourcc !== 'VP8X' && !IMAGE.has(c.fourcc));

// The picture of `encoded` with other metadata chunks: the colour profile
// goes before the picture and the rest after it, as the format needs.
export function withChunks(encoded, metadata) {
  const chunks = readChunks(encoded);
  const image = chunks.filter(c => IMAGE.has(c.fourcc));
  const { width, height, alpha } = geometry(chunks);
  const parts = [];
  if (metadata.length || chunks.some(c => c.fourcc === 'VP8X')) {
    const flags = metadata.reduce((n, c) => n | (FLAGS[c.fourcc] ?? 0), alpha || image.some(c => c.fourcc === 'ALPH') ? FLAG_ALPHA : 0);
    parts.push(chunk('VP8X', concat([Uint8Array.of(flags, 0, 0, 0), u24(width - 1), u24(height - 1)])));
  }
  const add = list => { for (const c of list) parts.push(chunk(c.fourcc, c.data)); };
  add(metadata.filter(c => c.fourcc === 'ICCP'));
  add(image);
  add(metadata.filter(c => c.fourcc !== 'ICCP'));
  const body = concat(parts);
  const head = bytesOf('RIFF\0\0\0\0WEBP');
  viewOf(head).setUint32(4, body.length + 4, true);
  return concat([head, body]);
}

export const pictureOnly = bytes => withChunks(bytes, []);

// The new picture with everything else of the original.
export function recompressed(encoded, original) {
  return concat([withChunks(encoded, extras(readChunks(original))), original.subarray(riffEnd(original))]);
}

// Null when the new file holds everything of the original but the picture,
// in the same size, otherwise the first difference.
export function webpDifference(original, candidate) {
  let a;
  let b;
  try {
    [a, b] = [original, candidate].map(bytes => {
      const chunks = readChunks(bytes);
      const rest = extras(chunks);
      return { ...geometry(chunks), rest: [...rest.filter(c => c.fourcc === 'ICCP'), ...rest.filter(c => c.fourcc !== 'ICCP')], tail: bytes.subarray(riffEnd(bytes)) };
    });
  } catch (err) {
    return `${err.message}.`;
  }
  if (a.width !== b.width || a.height !== b.height) return `The new file is ${b.width} × ${b.height} pixels and the original ${a.width} × ${a.height}.`;
  for (let i = 0; i < Math.max(a.rest.length, b.rest.length); i++) {
    const [x, y] = [a.rest[i], b.rest[i]];
    if (x?.fourcc !== y?.fourcc || !equal(x.data, y.data)) return `The WebP's ${(x ?? y).fourcc.trim()} block differs from the original's.`;
  }
  return equal(a.tail, b.tail) ? null : 'The data stored after the picture differs from the original\'s.';
}
