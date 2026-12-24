// ---------------------------------
// PNG TO JPEG OR WEBP: METADATA MAPPING (PL02a)
// ---------------------------------
// A PNG converted to JPEG or WebP keeps the metadata the new format can hold:
//   eXIf                         JPEG APP1 Exif, WebP EXIF chunk
//   iTXt "XML:com.adobe.xmp"     JPEG APP1 XMP, WebP "XMP " chunk
//   iCCP                         JPEG APP2 ICC_PROFILE, WebP ICCP chunk
//   pHYs                         JPEG APP0 JFIF density; WebP has no field
//   text chunks                  the blocks above or XMP, see text.js
//   IPTC in a text chunk         JPEG APP13; WebP keeps some of it in XMP
// Everything else is listed as lost before the user confirms, and the output
// is read back after writing: each mapped block must match the PNG's.
//
// Pure functions on Uint8Arrays. The compression worker imports this file,
// and the unit tests run the same code in Node.

import { readChunks, readHeader, decodePng, pixelReader, inflate } from './lossless.js';
import { isWebp, readChunks as webpChunks, readInfo, withChunks } from '../webp/container.js';
import { addIptc, addTexts, decodeRawProfile, decodeText, isRawProfile } from './text.js';

export const TARGETS = {
  'image/jpeg': { label: 'JPEG', ext: 'jpg' },
  'image/webp': { label: 'WebP', ext: 'webp' },
};

const XMP_KEYWORD = 'XML:com.adobe.xmp';
const EXIF_HEADER = bytesOf('Exif\0\0');
const XMP_HEADER = bytesOf('http://ns.adobe.com/xap/1.0/\0');
const ICC_HEADER = bytesOf('ICC_PROFILE\0');
const IPTC_HEADER = bytesOf('Photoshop 3.0\0');
const MAX_SEGMENT_PAYLOAD = 65533; // a JPEG segment length counts itself
const MAX_ICC_PART = MAX_SEGMENT_PAYLOAD - ICC_HEADER.length - 2;
const IMAGE_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS']);
const ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);
const COLOUR_CHUNKS = ['sRGB', 'gAMA', 'cHRM', 'cICP'];

function bytesOf(text) {
  return Uint8Array.from(text, c => c.charCodeAt(0));
}

function latin1(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function startsWith(bytes, prefix, at = 0) {
  if (bytes.length < at + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[at + i] !== prefix[i]) return false;
  return true;
}

// ---- reading the PNG ----

// The TIFF bytes of an eXIf chunk. Some writers put the JPEG "Exif\0\0"
// header in front; it is not part of the TIFF data.
function tiffOf(exif) {
  return startsWith(exif, EXIF_HEADER) ? exif.subarray(EXIF_HEADER.length) : exif;
}

export function exifOrientation(tiff) {
  if (tiff.length < 8) return 1;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!le && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return 1;
  const v = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const ifd = v.getUint32(4, le);
  if (ifd + 2 > tiff.length) return 1;
  const n = v.getUint16(ifd, le);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > tiff.length) break;
    if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
  }
  return 1;
}

// text: the bytes, or null when the chunk is damaged.
async function readText(type, d) {
  const k = d.indexOf(0);
  if (k < 1) return { type, keyword: '', text: null };
  const keyword = latin1(d.subarray(0, k));
  if (type === 'tEXt') return { type, keyword, text: d.slice(k + 1) };
  if (type === 'zTXt') return { type, keyword, text: await inflate(d.subarray(k + 2)) };
  const compressed = d[k + 1] === 1;
  const lang = d.indexOf(0, k + 3);
  const translated = lang === -1 ? -1 : d.indexOf(0, lang + 1);
  if (translated === -1) return { type, keyword, text: null };
  const body = d.subarray(translated + 1);
  return { type, keyword, text: compressed ? await inflate(body) : body.slice() };
}

async function anyTransparent(bytes, header, hasTrns) {
  if (header.colorType !== 4 && header.colorType !== 6 && !hasTrns) return false;
  const img = await decodePng(bytes);
  const read = pixelReader(img);
  const px = new Uint32Array(4);
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    read(i, px);
    if (px[3] < 65535) return true;
  }
  return false;
}

// Puts EXIF, XMP or IPTC stored as text where the real block would be.
// Returns false when it is damaged, or when the PNG has another such block.
function takeProfile(meta, { keyword, text }) {
  const profile = isRawProfile(keyword) ? decodeRawProfile(keyword, text) : null;
  if (!profile) return false;
  if (!meta[profile.kind]) meta[profile.kind] = profile.bytes;
  return equalBytes(meta[profile.kind], profile.bytes);
}

// Everything the conversion needs to know about one PNG.
export async function readPngMetadata(bytes) {
  const chunks = readChunks(bytes);
  const header = readHeader(bytes, chunks);
  const meta = {
    width: header.width, height: header.height,
    bitDepth: header.bitDepth, colorType: header.colorType,
    animated: false, hasTransparency: false,
    exif: null, orientation: 1, xmp: null, iptc: null,
    icc: null, iccName: null, iccSpace: null,
    phys: null, srgb: false, gama: null, chrm: null, cicp: null,
    texts: [], other: [],
  };
  let hasTrns = false;
  for (const c of chunks) {
    const d = bytes.subarray(c.dataStart, c.dataStart + c.length);
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (ANIMATION_CHUNKS.has(c.type)) { meta.animated = true; continue; }
    if (c.type === 'tRNS') hasTrns = true;
    if (IMAGE_CHUNKS.has(c.type)) continue;
    switch (c.type) {
      case 'eXIf':
        if (!meta.exif) {
          meta.exif = tiffOf(d).slice();
          meta.orientation = exifOrientation(meta.exif);
        } else meta.other.push(c.type);
        break;
      case 'iTXt': case 'tEXt': case 'zTXt': {
        let t;
        try {
          t = await readText(c.type, d);
        } catch { // compressed text that cannot be unpacked
          t = { type: c.type, keyword: latin1(d.subarray(0, Math.max(d.indexOf(0), 0))), text: null };
        }
        if (c.type === 'iTXt' && t.keyword === XMP_KEYWORD && t.text && !meta.xmp) meta.xmp = t.text;
        else meta.texts.push({ type: t.type, keyword: t.keyword, text: t.text && decodeText(t.text) });
        break;
      }
      case 'iCCP': {
        const k = d.indexOf(0);
        meta.iccName = latin1(d.subarray(0, k));
        meta.icc = await inflate(d.subarray(k + 2));
        meta.iccSpace = meta.icc.length >= 20 ? latin1(meta.icc.subarray(16, 20)) : null;
        break;
      }
      case 'pHYs':
        if (d.length >= 9) meta.phys = { x: view.getUint32(0), y: view.getUint32(4), unit: d[8] };
        break;
      case 'sRGB': meta.srgb = true; break;
      case 'gAMA': if (d.length >= 4) meta.gama = view.getUint32(0); break;
      case 'cHRM':
        if (d.length >= 32) meta.chrm = Array.from({ length: 8 }, (_, i) => view.getUint32(i * 4));
        break;
      case 'cICP': if (d.length >= 4) meta.cicp = Array.from(d.subarray(0, 4)); break;
      default: meta.other.push(c.type);
    }
  }
  meta.texts = meta.texts.filter(t => !takeProfile(meta, t));
  if (meta.exif) meta.orientation = exifOrientation(meta.exif);
  meta.hasTransparency = await anyTransparent(bytes, header, hasTrns);
  return meta;
}

// ---- the plan the user confirms ----

const SRGB_CHRM = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000];

// Which colour chunks say something other than sRGB. The output carries no
// profile for them, so a viewer reads it as sRGB.
function nonSrgbColourChunks(meta) {
  if (meta.srgb) return []; // sRGB overrides gAMA and cHRM
  const out = [];
  if (meta.cicp && !(meta.cicp[0] === 1 && meta.cicp[1] === 13 && meta.cicp[2] === 0)) out.push('cICP');
  if (meta.icc) return out; // the profile describes the colours
  if (meta.gama !== null && Math.abs(meta.gama - 45455) > 100) out.push('gAMA');
  if (meta.chrm && meta.chrm.some((v, i) => Math.abs(v - SRGB_CHRM[i]) > 100)) out.push('cHRM');
  return out;
}

// JFIF density from pHYs: dots per centimetre, or an aspect ratio.
export function jfifDensity(meta) {
  const p = meta.phys;
  if (!p) return { units: 0, x: 1, y: 1, kept: false };
  if (p.unit === 1) {
    const x = Math.round(p.x / 100);
    const y = Math.round(p.y / 100);
    if (x >= 1 && y >= 1 && x <= 65535 && y <= 65535) return { units: 2, x, y, kept: true };
  } else if (p.x >= 1 && p.y >= 1 && p.x <= 65535 && p.y <= 65535) {
    return { units: 0, x: p.x, y: p.y, kept: true };
  }
  return { units: 0, x: 1, y: 1, kept: false };
}

const fitsJpegSegment = (header, body) => header.length + body.length <= MAX_SEGMENT_PAYLOAD;
const iccFits = meta => meta.icc && meta.iccSpace !== 'GRAY';

// The blocks the new file gets: { exif, xmp, iptc, keeps, loses }. The PNG's
// text goes into the XMP as far as it fits.
export function mappedBlocks(meta, target) {
  const jpeg = target === 'image/jpeg';
  const { label } = TARGETS[target];
  const keeps = [];
  const loses = [];
  const fits = (header, block) => !jpeg || fitsJpegSegment(header, block);
  const take = (name, header, block) => {
    if (!block) return null;
    const ok = fits(header, block);
    if (ok) keeps.push(name);
    else loses.push(`${name}: too large for one JPEG segment`);
    return ok ? block : null;
  };
  const exif = take('EXIF', EXIF_HEADER, meta.exif);
  let xmp = take('XMP', XMP_HEADER, meta.xmp);
  let iptc = null;
  if (jpeg) iptc = take('IPTC', IPTC_HEADER, meta.iptc);
  else if (meta.iptc) {
    const r = addIptc(xmp, meta.iptc);
    if (r.xmp !== xmp) keeps.push('IPTC caption and keywords in the XMP');
    xmp = r.xmp;
    loses.push(...r.lost.map(l => `${l}: WebP has no place for IPTC`));
  }

  const before = xmp;
  const kept = [];
  for (const t of meta.texts) {
    const next = t.text === null ? null : addTexts(before, [...kept, t]);
    if (next && fits(XMP_HEADER, next)) {
      kept.push(t);
      xmp = next;
      keeps.push(`Text "${t.keyword}" in the XMP`);
    } else {
      const why = t.text === null ? 'it is damaged' : next ? `too large for one JPEG segment` : `the XMP cannot be read, and ${label} has no other place for it`;
      loses.push(`Text chunk ${t.type} "${t.keyword}": ${why}`);
    }
  }
  return { exif, xmp, iptc, keeps, loses };
}

// What the conversion keeps and loses. refused: why it cannot run at all.
// needsBackground: JPEG has no transparency, so the user must pick a colour.
export function planConversion(meta, target) {
  const t = TARGETS[target];
  if (!t) throw new Error(`Unknown conversion target ${target}`);
  const jpeg = target === 'image/jpeg';
  const keeps = [];
  const loses = [];
  let refused = null;
  if (meta.animated) refused = 'Animated PNG: converting would keep only the first frame';
  else if (meta.orientation !== 1) {
    refused = `The PNG has EXIF orientation ${meta.orientation}. Converting a rotated PNG is not supported yet`;
  }
  const needsBackground = jpeg && meta.hasTransparency;
  if (needsBackground) loses.push('Transparency: JPEG has none, so the image is flattened onto the background colour you pick');
  if (meta.bitDepth === 16) loses.push('16-bit samples become 8-bit');

  const blocks = mappedBlocks(meta, target);
  keeps.push(...blocks.keeps);
  if (meta.icc) {
    if (iccFits(meta)) keeps.push(`ICC profile "${meta.iccName}"`);
    else loses.push(`ICC profile "${meta.iccName}": a greyscale profile cannot describe a colour ${t.label}`);
  }
  if (meta.phys) {
    if (!jpeg) loses.push('Pixel density (pHYs): WebP has no field for it');
    else if (jfifDensity(meta).kept) keeps.push('Pixel density, as JFIF density');
    else loses.push('Pixel density (pHYs): outside the JFIF range');
  }
  for (const type of nonSrgbColourChunks(meta)) {
    loses.push(`Colour chunk ${type}: it describes colours other than sRGB, and the ${t.label} is read as sRGB`);
  }
  loses.push(...blocks.loses);
  for (const type of meta.other) loses.push(`PNG chunk ${type}: no ${t.label} equivalent`);
  return { target, refused, needsBackground, keeps, loses };
}

// ---- JPEG ----

function segment(marker, payload) {
  const len = payload.length + 2;
  return concat([Uint8Array.of(0xff, marker, len >> 8, len & 0xff), payload]);
}

// The segments that go after SOI, in order: APP0 JFIF, APP1 Exif, APP1 XMP,
// APP13 IPTC, APP2 ICC profile in as many parts as it needs.
export function jpegSegments(meta) {
  const d = jfifDensity(meta);
  const out = [segment(0xe0, Uint8Array.of(
    0x4a, 0x46, 0x49, 0x46, 0, 1, 1, d.units, d.x >> 8, d.x & 0xff, d.y >> 8, d.y & 0xff, 0, 0,
  ))];
  const { exif, xmp, iptc } = mappedBlocks(meta, 'image/jpeg');
  if (exif) out.push(segment(0xe1, concat([EXIF_HEADER, exif])));
  if (xmp) out.push(segment(0xe1, concat([XMP_HEADER, xmp])));
  if (iptc) out.push(segment(0xed, concat([IPTC_HEADER, iptc])));
  if (iccFits(meta)) {
    const count = Math.ceil(meta.icc.length / MAX_ICC_PART);
    if (count > 255) throw new Error('ICC profile too large for a JPEG');
    for (let k = 0; k < count; k++) {
      const part = meta.icc.subarray(k * MAX_ICC_PART, (k + 1) * MAX_ICC_PART);
      out.push(segment(0xe2, concat([ICC_HEADER, Uint8Array.of(k + 1, count), part])));
    }
  }
  return out;
}

// Segments before the image data: { marker, start, end, payload }. Stops at
// the first segment that is not APPn or COM, or at SOS.
function jpegHeaderSegments(bytes) {
  const out = [];
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) break;
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    out.push({ marker, start: i, end: i + 2 + len, payload: bytes.subarray(i + 4, i + 2 + len) });
    i += 2 + len;
  }
  return out;
}

// The browser's JPEG with its own APPn and COM segments replaced by the
// mapped metadata.
export function buildJpeg(encoded, meta) {
  if (encoded[0] !== 0xff || encoded[1] !== 0xd8) throw new Error('The encoder did not return a JPEG');
  let rest = 2;
  for (const s of jpegHeaderSegments(encoded)) {
    if (!((s.marker >= 0xe0 && s.marker <= 0xef) || s.marker === 0xfe)) break;
    rest = s.end;
  }
  return concat([Uint8Array.of(0xff, 0xd8), ...jpegSegments(meta), encoded.subarray(rest)]);
}

function readJpeg(bytes) {
  const got = { exif: null, xmp: null, iptc: null, icc: null, density: null, width: null, height: null };
  const iccParts = [];
  for (const s of jpegHeaderSegments(bytes)) {
    const p = s.payload;
    if (s.marker === 0xe0 && startsWith(p, bytesOf('JFIF\0')) && p.length >= 12) {
      got.density = { units: p[7], x: (p[8] << 8) | p[9], y: (p[10] << 8) | p[11] };
    } else if (s.marker === 0xe1 && startsWith(p, EXIF_HEADER)) {
      got.exif = p.subarray(EXIF_HEADER.length);
    } else if (s.marker === 0xe1 && startsWith(p, XMP_HEADER)) {
      got.xmp = p.subarray(XMP_HEADER.length);
    } else if (s.marker === 0xed && startsWith(p, IPTC_HEADER)) {
      got.iptc = p.subarray(IPTC_HEADER.length);
    } else if (s.marker === 0xe2 && startsWith(p, ICC_HEADER)) {
      iccParts[p[ICC_HEADER.length] - 1] = p.subarray(ICC_HEADER.length + 2);
    } else if (s.marker >= 0xc0 && s.marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(s.marker)) {
      got.height = (p[1] << 8) | p[2];
      got.width = (p[3] << 8) | p[4];
    }
  }
  if (iccParts.length) got.icc = iccParts.includes(undefined) ? new Uint8Array(0) : concat(iccParts);
  return got;
}

// ---- WebP ----

// The browser's WebP with the ICC profile, EXIF and XMP chunks.
export function buildWebp(encoded, meta) {
  const { exif, xmp } = mappedBlocks(meta, 'image/webp');
  const metadata = [['ICCP', iccFits(meta) ? meta.icc : null], ['EXIF', exif], ['XMP ', xmp]];
  return withChunks(encoded, metadata.filter(([, data]) => data).map(([fourcc, data]) => ({ fourcc, data })));
}

function readWebp(bytes) {
  const chunks = webpChunks(bytes);
  const find = f => chunks.find(x => x.fourcc === f)?.data ?? null;
  const { width, height } = readInfo(bytes);
  return { exif: find('EXIF'), xmp: find('XMP '), icc: find('ICCP'), density: null, width, height };
}

// ---- readback ----

export function sniffOutput(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (isWebp(bytes)) return 'image/webp';
  return null;
}

// Reads the written file back. Returns null when the format, the size and
// every block the plan keeps match the PNG, otherwise the first difference.
export function convertedFailure(meta, output, target) {
  const type = sniffOutput(output);
  if (type !== target) return `Output is ${type || 'not an image'}, expected ${TARGETS[target].label}`;
  let got;
  try {
    got = target === 'image/jpeg' ? readJpeg(output) : readWebp(output);
  } catch (err) {
    return `Output could not be read back: ${err.message}`;
  }
  if (got.width !== meta.width || got.height !== meta.height) {
    return `Output is ${got.width}x${got.height}, expected ${meta.width}x${meta.height}`;
  }
  const blocks = mappedBlocks(meta, target);
  const expect = [
    ['EXIF', blocks.exif, got.exif],
    ['XMP', blocks.xmp, got.xmp],
    ['IPTC', blocks.iptc, got.iptc ?? null],
    ['ICC profile', iccFits(meta) ? meta.icc : null, got.icc],
  ];
  for (const [name, want, have] of expect) {
    if (want && !equalBytes(want, have)) return `${name} in the output does not match the PNG`;
    if (!want && have) return `Output has ${name} that the PNG did not`;
  }
  if (target === 'image/jpeg') {
    const d = jfifDensity(meta);
    const h = got.density;
    if (!h || h.units !== d.units || h.x !== d.x || h.y !== d.y) return 'JFIF density in the output does not match the PNG';
  }
  return null;
}

// The output file name: the same base name with the new extension.
export function convertedName(name, target) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return `${base}.${TARGETS[target].ext}`;
}
