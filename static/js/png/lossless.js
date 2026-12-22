// ---------------------------------
// LOSSLESS PNG OPTIMIZATION WITH OXIPNG
// ---------------------------------
// oxipng works on the original PNG bytes, so it keeps 16-bit samples,
// palettes and the colour under transparent pixels. It may also store the
// pixels in a smaller form: no alpha channel, greyscale, a palette or a lower
// bit depth.
//
// Three rules hold for every output:
// 1. Metadata stays byte for byte. oxipng rewrites some chunks, for example it
//    recompresses iCCP, so the output is rebuilt from the original's chunks.
//    Only the chunks that describe the pixels come from oxipng.
// 2. An ICC profile must still fit the image. An RGB profile cannot describe a
//    greyscale PNG, so an output that moved between colour and greyscale is
//    refused when the original has an iCCP chunk.
// 3. Every pixel must match. Both files are decoded here, at full bit depth,
//    and compared sample by sample, including the colour under transparent
//    pixels.
//
// Pure functions on Uint8Arrays. The worker passes oxipng in as `encode`, and
// the unit tests run the same code in Node.

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Chunks that describe the pixels. They come from oxipng's output, because
// their layout depends on the colour type oxipng chose.
const PIXEL_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'bKGD', 'sBIT', 'hIST', 'IDAT', 'IEND']);
const PIXEL_ANCILLARY = new Set(['sBIT', 'PLTE', 'tRNS', 'bKGD', 'hIST']);

// Chunks this module knows. Any other chunk is copied only if its name marks
// it safe to copy into changed image data (lower-case fourth letter).
const KNOWN_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB',
  'cICP', 'mDCv', 'cLLi', 'tEXt', 'zTXt', 'iTXt', 'bKGD', 'hIST', 'pHYs', 'sPLT',
  'eXIf', 'tIME',
]);
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export const OXIPNG_VERSION = 'jsquash-oxipng-2.3.0';
export const DEFAULT_LEVEL = 2;
export const THOROUGH_LEVEL = 4;

export function isPng(bytes) {
  return bytes.length >= 8 && SIGNATURE.every((v, i) => bytes[i] === v);
}

// Every chunk as { type, start, end, dataStart, length }. Throws on a
// truncated chunk.
export function readChunks(bytes) {
  if (!isPng(bytes)) throw new Error('The file is not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let i = 8;
  while (i + 12 <= bytes.length) {
    const length = view.getUint32(i);
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    const end = i + 12 + length;
    if (end > bytes.length) throw new Error(`PNG chunk ${type} is truncated`);
    chunks.push({ type, start: i, end, dataStart: i + 8, length });
    i = end;
    if (type === 'IEND') break;
  }
  if (!chunks.length || chunks[0].type !== 'IHDR') throw new Error('PNG does not start with IHDR');
  if (chunks[chunks.length - 1].type !== 'IEND') throw new Error('PNG has no IEND chunk');
  return chunks;
}

export function readHeader(bytes, chunks = readChunks(bytes)) {
  const d = chunks[0].dataStart;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(d),
    height: view.getUint32(d + 4),
    bitDepth: bytes[d + 8],
    colorType: bytes[d + 9],
    interlace: bytes[d + 12],
  };
}

// Why this PNG is left as it is, or null when oxipng may process it.
export function unsupportedReason(chunks) {
  for (const { type } of chunks) {
    if (ANIMATION_CHUNKS.has(type)) {
      return 'Animated PNG: re-encoding would keep only the first frame, so the file is left as it is';
    }
  }
  for (const { type } of chunks) {
    if (KNOWN_CHUNKS.has(type)) continue;
    const safeToCopy = (type.charCodeAt(3) & 0x20) !== 0;
    if (!safeToCopy) {
      return `PNG chunk ${type} must not be copied into changed image data, so the file is left as it is`;
    }
  }
  return null;
}

const isGrey = colorType => colorType === 0 || colorType === 4;

// Rebuilds the output from the original's chunks, byte for byte, with the
// pixel chunks of oxipng's output. Ancillary chunks keep their place before
// or after the image data, and data after the end of the PNG is kept.
export function rebuildPng(original, encoded) {
  const orig = readChunks(original);
  const enc = readChunks(encoded);
  const firstIdat = orig.findIndex(c => c.type === 'IDAT');
  if (firstIdat === -1) throw new Error('Original PNG has no IDAT chunk');
  if (!enc.some(c => c.type === 'IDAT')) throw new Error('Encoded PNG has no IDAT chunk');

  const take = (bytes, c) => bytes.subarray(c.start, c.end);
  const parts = [original.subarray(0, 8), take(encoded, enc[0])];
  for (const c of orig.slice(1, firstIdat)) if (!PIXEL_CHUNKS.has(c.type)) parts.push(take(original, c));
  for (const c of enc) if (PIXEL_ANCILLARY.has(c.type)) parts.push(take(encoded, c));
  for (const c of enc) if (c.type === 'IDAT') parts.push(take(encoded, c));
  for (const c of orig.slice(firstIdat)) if (!PIXEL_CHUNKS.has(c.type)) parts.push(take(original, c));
  parts.push(take(encoded, enc[enc.length - 1])); // IEND
  parts.push(original.subarray(orig[orig.length - 1].end)); // anything after it, such as a phone's own data

  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concatIdat(bytes, chunks) {
  const idats = chunks.filter(c => c.type === 'IDAT');
  const out = new Uint8Array(idats.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of idats) { out.set(bytes.subarray(c.dataStart, c.dataStart + c.length), o); o += c.length; }
  return out;
}

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decodes a PNG to one sample per channel per pixel, at the file's own bit
// depth: Uint8Array up to 8 bits, Uint16Array for 16 bits. Palette images
// keep their indexes; readPixel() resolves them.
export async function decodePng(bytes) {
  const chunks = readChunks(bytes);
  const h = readHeader(bytes, chunks);
  const ch = CHANNELS[h.colorType];
  if (!ch) throw new Error(`Unknown PNG colour type ${h.colorType}`);
  if (![1, 2, 4, 8, 16].includes(h.bitDepth)) throw new Error(`Unknown PNG bit depth ${h.bitDepth}`);
  const bitsPerPixel = ch * h.bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const raw = await inflate(concatIdat(bytes, chunks));
  const samples = h.bitDepth === 16
    ? new Uint16Array(h.width * h.height * ch)
    : new Uint8Array(h.width * h.height * ch);

  const passes = h.interlace ? ADAM7 : [[0, 0, 1, 1]];
  let pos = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((h.width - x0) / dx);
    const ph = Math.ceil((h.height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const rowBytes = Math.ceil((pw * bitsPerPixel) / 8);
    let prev = new Uint8Array(rowBytes);
    let cur = new Uint8Array(rowBytes);
    for (let py = 0; py < ph; py++) {
      if (pos + 1 + rowBytes > raw.length) throw new Error('PNG image data is shorter than its size needs');
      const filter = raw[pos];
      cur.set(raw.subarray(pos + 1, pos + 1 + rowBytes));
      pos += 1 + rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        switch (filter) {
          case 0: break;
          case 1: cur[i] = (cur[i] + a) & 0xff; break;
          case 2: cur[i] = (cur[i] + b) & 0xff; break;
          case 3: cur[i] = (cur[i] + ((a + b) >> 1)) & 0xff; break;
          case 4: cur[i] = (cur[i] + paeth(a, b, c)) & 0xff; break;
          default: throw new Error(`Unknown PNG filter type ${filter}`);
        }
      }
      const y = y0 + py * dy;
      for (let px = 0; px < pw; px++) {
        const base = ((y * h.width) + x0 + px * dx) * ch;
        for (let s = 0; s < ch; s++) {
          const k = px * ch + s;
          let v;
          if (h.bitDepth === 16) v = (cur[k * 2] << 8) | cur[k * 2 + 1];
          else if (h.bitDepth === 8) v = cur[k];
          else {
            const bit = k * h.bitDepth;
            v = (cur[bit >> 3] >> (8 - h.bitDepth - (bit & 7))) & ((1 << h.bitDepth) - 1);
          }
          samples[base + s] = v;
        }
      }
      [prev, cur] = [cur, prev];
    }
  }

  let palette = null;
  let trns = null;
  for (const c of chunks) {
    if (c.type === 'PLTE') palette = bytes.slice(c.dataStart, c.dataStart + c.length);
    if (c.type === 'tRNS') trns = bytes.slice(c.dataStart, c.dataStart + c.length);
  }
  if (h.colorType === 3 && !palette) throw new Error('Palette PNG has no PLTE chunk');
  return { ...h, channels: ch, samples, palette, trns };
}

const SCALE = { 1: 65535, 2: 21845, 4: 4369, 8: 257, 16: 1 };

// Pixel i as 16-bit red, green, blue and alpha, written into out.
export function pixelReader(img) {
  const { samples: S, colorType, bitDepth, palette, trns } = img;
  const m = SCALE[bitDepth];
  const key = trns && trns.length >= 2
    ? Array.from({ length: trns.length >> 1 }, (_, k) => (trns[k * 2] << 8) | trns[k * 2 + 1])
    : null;
  switch (colorType) {
    case 0: return (i, out) => {
      const g = S[i];
      out[0] = out[1] = out[2] = g * m;
      out[3] = key && g === key[0] ? 0 : 65535;
    };
    case 2: return (i, out) => {
      const r = S[i * 3], g = S[i * 3 + 1], b = S[i * 3 + 2];
      out[0] = r * m; out[1] = g * m; out[2] = b * m;
      out[3] = key && key.length >= 3 && r === key[0] && g === key[1] && b === key[2] ? 0 : 65535;
    };
    case 3: return (i, out) => {
      const p = S[i];
      if (p * 3 + 2 >= palette.length) throw new Error('PNG palette index out of range');
      out[0] = palette[p * 3] * 257; out[1] = palette[p * 3 + 1] * 257; out[2] = palette[p * 3 + 2] * 257;
      out[3] = (trns && p < trns.length ? trns[p] : 255) * 257;
    };
    case 4: return (i, out) => {
      out[0] = out[1] = out[2] = S[i * 2] * m;
      out[3] = S[i * 2 + 1] * m;
    };
    default: return (i, out) => {
      out[0] = S[i * 4] * m; out[1] = S[i * 4 + 1] * m; out[2] = S[i * 4 + 2] * m; out[3] = S[i * 4 + 3] * m;
    };
  }
}

// null when every pixel matches, otherwise where the first difference is.
export function pixelDifference(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    return `size changed from ${a.width}x${a.height} to ${b.width}x${b.height}`;
  }
  const ra = pixelReader(a), rb = pixelReader(b);
  const pa = new Uint32Array(4), pb = new Uint32Array(4);
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    ra(i, pa); rb(i, pb);
    if (pa[0] !== pb[0] || pa[1] !== pb[1] || pa[2] !== pb[2] || pa[3] !== pb[3]) {
      return `pixel ${i % a.width},${Math.floor(i / a.width)} differs`;
    }
  }
  return null;
}

// Runs oxipng and returns the checked output bytes. encode(bytes, level)
// returns oxipng's PNG. Throws with a reason the user can read.
export async function optimisePngLossless(original, { level = DEFAULT_LEVEL, encode }) {
  const chunks = readChunks(original);
  const skip = unsupportedReason(chunks);
  if (skip) throw new Error(skip);
  const encoded = encode(original, level);
  const out = rebuildPng(original, encoded);

  const before = readHeader(original, chunks);
  const after = readHeader(out);
  if (chunks.some(c => c.type === 'iCCP') && isGrey(before.colorType) !== isGrey(after.colorType)) {
    throw new Error(isGrey(after.colorType)
      ? 'oxipng stored the image as greyscale, which its RGB colour profile cannot describe'
      : 'oxipng stored the image in colour, which its greyscale colour profile cannot describe');
  }
  const diff = pixelDifference(await decodePng(original), await decodePng(out));
  if (diff) throw new Error(`The optimized PNG does not match the original: ${diff}`);
  return out;
}
