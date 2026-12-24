// Before a photo may replace an original in Immich (A07, spec 13.3), its
// embedded metadata must equal the original's byte for byte. The optimizer's
// format check compares lengths only, so this one reads the bytes itself and
// shares no code with the compressor that wrote them, except for WebP, whose
// chunks both read with webp/container.js.
//
// What may differ in a JPEG:
// - the orientation tags, because the compressed picture is stored upright;
// - for a rotated photo, the size tags and the EXIF thumbnail;
// - the MPF index and the XMP length of extra images, which describe where the
//   data after the main image is.
// A photo with metadata changes is not checked here: ExifTool's read-back
// covers it (metadata/plan.js, checkWrite).
//
// ArrayBuffers in, a reason or null out, so Node tests run the same code.

import { isWebp, webpDifference } from '../webp/container.js';

const PNG_KEPT = new Set(['tEXt', 'zTXt', 'iTXt', 'iCCP', 'eXIf', 'pHYs']);
const EXIF = 'Exif\0\0';
const XMP = 'http://ns.adobe.com/xap/1.0/\0';
const MPF = 'MPF\0';

const latin1 = bytes => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
};
const startsWith = (bytes, text) => bytes.length >= text.length && latin1(bytes.subarray(0, text.length)) === text;
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// { segments, scanAt }: APP1 to APP15 and COM, in file order.
function jpegParts(bytes) {
  const segments = [];
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) break;
    const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    if (end > bytes.length || end < i + 4) return null;
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) segments.push({ marker, data: bytes.subarray(i + 4, end) });
    i = end;
  }
  return { segments, scanAt: i };
}

// Everything after the main image's end marker.
function tailOf(bytes, scanAt) {
  let i = scanAt;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const m = bytes[i + 1];
    if (m === 0xd9) return bytes.subarray(i + 2);
    if (m === 0x00 || m === 0xff || (m >= 0xd0 && m <= 0xd7)) { i += m === 0xff ? 1 : 2; continue; }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]); // the next scan's header or a table
  }
  return bytes.subarray(bytes.length);
}

// The parts of an EXIF block compression may rewrite, as [start, end) ranges,
// and the photo's orientation.
function exifRanges(data) {
  const tiff = data.subarray(EXIF.length);
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (tiff.length < 8) return { orientation: 1, always: [], turned: [] };
  const le = view.getUint16(0) === 0x4949;
  const ifd = at => {
    if (!at || at + 2 > tiff.length) return null;
    const count = view.getUint16(at, le);
    const end = at + 2 + count * 12;
    if (end > tiff.length) return null;
    const tags = new Map();
    for (let e = at + 2; e < end; e += 12) tags.set(view.getUint16(e, le), { type: view.getUint16(e + 2, le), at: e + 8 });
    return { tags, next: end + 4 <= tiff.length ? view.getUint32(end, le) : 0 };
  };
  const value = (dir, tag) => {
    const t = dir?.tags.get(tag);
    if (!t) return null;
    return t.type === 3 ? view.getUint16(t.at, le) : view.getUint32(t.at, le);
  };
  const base = EXIF.length;
  const field = (dir, tag) => {
    const t = dir?.tags.get(tag);
    return t ? [[base + t.at, base + t.at + 4]] : [];
  };
  const main = ifd(view.getUint32(4, le));
  const exif = ifd(value(main, 0x8769));
  const thumb = ifd(main?.next);
  const start = value(thumb, 0x0201);
  const length = value(thumb, 0x0202);
  return {
    orientation: value(main, 0x0112) ?? 1,
    always: field(main, 0x0112),
    turned: [
      ...field(main, 0x0100), ...field(main, 0x0101), ...field(exif, 0xa002), ...field(exif, 0xa003),
      ...field(thumb, 0x0100), ...field(thumb, 0x0101), ...field(thumb, 0x0112), ...field(thumb, 0x0202),
      ...(start && length ? [[base + start, base + start + length]] : []),
    ],
  };
}

function equalOutside(a, b, ranges) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && !ranges.some(([from, to]) => i >= from && i < to)) return false;
  }
  return true;
}

// XMP text with the values compression may rewrite blanked out.
function comparableXmp(data, turned) {
  const blank = (text, name) => text
    .replace(new RegExp(`(${name}\\s*=\\s*["'])\\s*\\d+\\s*(["'])`, 'g'), '$1#$2')
    .replace(new RegExp(`(<${name}>)\\s*\\d+\\s*(</${name}>)`, 'g'), '$1#$2');
  let text = blank(latin1(data), 'tiff:Orientation');
  if (!turned) return text;
  for (const name of ['tiff:ImageWidth', 'tiff:ImageLength', 'exif:PixelXDimension', 'exif:PixelYDimension', '[\\w.-]+:Length']) text = blank(text, name);
  return text;
}

const label = seg => (startsWith(seg.data, EXIF) ? 'EXIF' : startsWith(seg.data, XMP) ? 'XMP' : seg.marker === 0xfe ? 'comment' : `APP${seg.marker - 0xe0}`);

function jpegDifference(original, candidate) {
  const a = jpegParts(original);
  const b = jpegParts(candidate);
  if (!a || !b) return 'A metadata block is cut off.';
  if (a.segments.length !== b.segments.length) return `The new file has ${b.segments.length} metadata blocks and the original has ${a.segments.length}.`;
  const exif = a.segments.find(s => startsWith(s.data, EXIF));
  const ranges = exif ? exifRanges(exif.data) : null;
  const turned = !!ranges && ranges.orientation >= 2 && ranges.orientation <= 8;
  for (const [i, x] of a.segments.entries()) {
    const y = b.segments[i];
    let same = false;
    if (x.marker !== y.marker) same = false;
    else if (x === exif) same = equalOutside(x.data, y.data, turned ? [...ranges.always, ...ranges.turned] : ranges.always);
    else if (startsWith(x.data, XMP)) same = comparableXmp(x.data, turned) === comparableXmp(y.data, turned);
    else if (x.marker === 0xe2 && startsWith(x.data, MPF)) same = startsWith(y.data, MPF) && x.data.length === y.data.length;
    else same = equal(x.data, y.data);
    if (!same) return `The ${label(x)} block differs from the original's.`;
  }
  const before = tailOf(original, a.scanAt);
  const after = tailOf(candidate, b.scanAt);
  // A rotated photo's extra images are turned, so their bytes differ.
  if (turned ? (before.length > 0) !== (after.length > 0) : !equal(before, after)) {
    return 'The data stored after the picture, such as an HDR gain map, differs from the original\'s.';
  }
  return null;
}

function pngChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let i = 8;
  while (i + 12 <= bytes.length) {
    const length = view.getUint32(i);
    const type = latin1(bytes.subarray(i + 4, i + 8));
    if (i + 12 + length > bytes.length) return null;
    if (PNG_KEPT.has(type)) out.push(type + latin1(bytes.subarray(i + 8, i + 8 + length)));
    if (type === 'IEND') break;
    i += 12 + length;
  }
  return out.sort();
}

function pngDifference(original, candidate) {
  const a = pngChunks(original);
  const b = pngChunks(candidate);
  if (!a || !b) return 'A PNG chunk is cut off.';
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `The PNG's ${(a[i] ?? b[i]).slice(0, 4)} metadata differs from the original's.`;
  }
  return null;
}

// Null when the embedded metadata is the original's, otherwise what differs.
export function embeddedDifference(originalBuffer, candidateBuffer) {
  const a = new Uint8Array(originalBuffer);
  const b = new Uint8Array(candidateBuffer);
  const type = x => (x[0] === 0xff && x[1] === 0xd8 ? 'jpeg' : x[0] === 0x89 && x[1] === 0x50 ? 'png' : isWebp(x) ? 'webp' : null);
  if (!type(a) || type(a) !== type(b)) return 'The new file has another format than the original.';
  if (type(a) === 'webp') return webpDifference(a, b);
  return type(a) === 'jpeg' ? jpegDifference(a, b) : pngDifference(a, b);
}
