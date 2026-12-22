// Ultra HDR: a JPEG with a second, smaller JPEG after its main image. That
// gain map says how much brighter each area should be on an HDR screen.
// Three places describe it: the MPF index (APP2 "MPF") holds its position and
// size, the main image's XMP (GContainer) holds its size, and its own XMP or
// ISO 21496-1 segment holds the brightness settings.
//
// readGainMap finds it in the original. attachGainMap puts it after a newly
// encoded main image and corrects the index and the size. Bytes in, bytes
// out, no canvas, so the worker and the Node tests share it.

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const ISO_HEADER = 'urn:iso:std:iso:ts:21496:-1\0';
const HDRGM_NAMESPACE = 'http://ns.adobe.com/hdr-gain-map/1.0/';
const MPF_COUNT = 0xb001;
const MPF_ENTRIES = 0xb002;
const ENTRY_SIZE = 16;

function latin1(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

function startsWith(bytes, header) {
  if (bytes.length < header.length) return false;
  for (let i = 0; i < header.length; i++) if (bytes[i] !== header.charCodeAt(i)) return false;
  return true;
}

// Segments before the scan: { marker, start, end, data }, data without the
// marker and the length.
function headerSegments(bytes) {
  const out = [];
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    if (end > bytes.length || end < i + 4) break;
    out.push({ marker, start: i, end, data: bytes.subarray(i + 4, end) });
    i = end;
  }
  return out;
}

// A TIFF block's first IFD: { view, le, entries: Map(tag -> entry offset) }.
function readIfd(tiff) {
  if (tiff.length < 14) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const order = view.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const le = order === 0x4949;
  const ifd = view.getUint32(4, le);
  if (ifd + 2 > tiff.length) return null;
  const count = view.getUint16(ifd, le);
  if (ifd + 2 + count * 12 > tiff.length) return null;
  const entries = new Map();
  for (let i = 0; i < count; i++) entries.set(view.getUint16(ifd + 2 + i * 12, le), ifd + 2 + i * 12);
  return { view, le, entries };
}

// The MPF index. Offsets in it count from `base`, the start of its TIFF
// block, except the main image's, which is 0.
function readMpf(bytes) {
  const seg = headerSegments(bytes).find(s => s.marker === 0xe2 && startsWith(s.data, 'MPF\0'));
  if (!seg) return null;
  const base = seg.start + 8;
  const ifd = readIfd(bytes.subarray(base, seg.end));
  if (!ifd || !ifd.entries.has(MPF_COUNT) || !ifd.entries.has(MPF_ENTRIES)) return null;
  const { view, le, entries } = ifd;
  const countAt = entries.get(MPF_COUNT) + 8;
  const listEntry = entries.get(MPF_ENTRIES);
  const count = view.getUint32(countAt, le);
  const listAt = view.getUint32(listEntry + 8, le);
  if (count < 1 || view.getUint32(listEntry + 4, le) < count * ENTRY_SIZE) return null;
  if (listAt + count * ENTRY_SIZE > view.byteLength) return null;
  const images = [];
  for (let i = 0; i < count; i++) {
    const at = listAt + i * ENTRY_SIZE;
    images.push({ size: view.getUint32(at + 4, le), offset: view.getUint32(at + 8, le) });
  }
  return { base, view, le, countAt, listEntry, listAt, images };
}

function isGainMap(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  return headerSegments(bytes).some(s =>
    (s.marker === 0xe2 && startsWith(s.data, ISO_HEADER)) ||
    (s.marker === 0xe1 && startsWith(s.data, XMP_HEADER) && latin1(s.data).includes(HDRGM_NAMESPACE)));
}

function exifOrientation(bytes) {
  const seg = headerSegments(bytes).find(s => s.marker === 0xe1 && startsWith(s.data, 'Exif\0\0'));
  const ifd = seg && readIfd(seg.data.subarray(6));
  const at = ifd && ifd.entries.get(0x0112);
  const value = at ? ifd.view.getUint16(at + 8, ifd.le) : 1;
  return value >= 1 && value <= 8 ? value : 1;
}

// The gain map in an original JPEG, or null:
// { bytes, index, orientation }. `index` is its place in the MPF list and
// `orientation` is the photo's EXIF orientation, which applies to both images.
export function readGainMap(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const mpf = readMpf(bytes);
  if (!mpf) return null;
  for (let index = 1; index < mpf.images.length; index++) {
    const { size, offset } = mpf.images[index];
    const start = mpf.base + offset;
    if (!offset || !size || start + size > bytes.length) continue;
    const image = bytes.slice(start, start + size);
    if (isGainMap(image)) return { bytes: image, index, orientation: exifOrientation(bytes) };
  }
  return null;
}

// The canvas matrix that turns a stored w x h image upright, and the size it
// then has.
export function uprightTransform(orientation, w, h) {
  const matrix = {
    2: [-1, 0, 0, 1, w, 0],
    3: [-1, 0, 0, -1, w, h],
    4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, h, 0],
    7: [0, -1, -1, 0, h, w],
    8: [0, -1, 1, 0, 0, w],
  }[orientation] || [1, 0, 0, 1, 0, 0];
  return orientation >= 5 ? { matrix, width: h, height: w } : { matrix, width: w, height: h };
}

// Sets the gain map's size in the main image's XMP, and the main image's
// padding to 0 because the gain map now follows it directly. Returns the same
// array when nothing has to change.
function updateContainerXmp(jpeg, gainSize) {
  for (const seg of headerSegments(jpeg)) {
    if (seg.marker !== 0xe1 || !startsWith(seg.data, XMP_HEADER)) continue;
    const text = latin1(seg.data);
    const next = text.replace(/<[\w.-]+:Item\s[^>]*>/g, item => {
      if (/:Semantic\s*=\s*["']GainMap["']/.test(item)) return item.replace(/(:Length\s*=\s*["'])\d+/, `$1${gainSize}`);
      if (/:Semantic\s*=\s*["']Primary["']/.test(item)) return item.replace(/(:Padding\s*=\s*["'])\d+/, '$10');
      return item;
    });
    if (next === text) continue;
    const length = next.length + 2;
    if (length > 0xffff) throw new Error('The photo\'s XMP has no room for the new gain map size');
    const out = new Uint8Array(jpeg.length + next.length - text.length);
    out.set(jpeg.subarray(0, seg.start));
    out.set([0xff, 0xe1, length >> 8, length & 0xff], seg.start);
    for (let i = 0; i < next.length; i++) out[seg.start + 4 + i] = next.charCodeAt(i);
    out.set(jpeg.subarray(seg.end), seg.start + 4 + next.length);
    return out;
  }
  return jpeg;
}

// `jpeg` is the new main image with the original's header segments, `gain`
// the gain map to store and `index` its place in the original MPF list.
// The new index lists these two images only. Other images the original held
// are not carried over, so their entries would point at nothing.
export function attachGainMap(jpeg, gain, index) {
  const main = updateContainerXmp(jpeg, gain.length);
  const out = new Uint8Array(main.length + gain.length);
  out.set(main);
  out.set(gain, main.length);

  const mpf = readMpf(out);
  if (!mpf || index >= mpf.images.length) throw new Error('The photo\'s image index is missing, so its HDR gain map cannot be kept');
  const { view, le, listAt } = mpf;
  if (index !== 1) {
    for (let i = 0; i < ENTRY_SIZE; i++) view.setUint8(listAt + ENTRY_SIZE + i, view.getUint8(listAt + index * ENTRY_SIZE + i));
  }
  if (mpf.images.length > 2) {
    view.setUint32(mpf.countAt, 2, le);
    view.setUint32(mpf.listEntry + 4, 2 * ENTRY_SIZE, le);
    // Links from one image to another use the old numbering.
    view.setUint32(listAt + 12, 0, le);
    view.setUint32(listAt + ENTRY_SIZE + 12, 0, le);
  }
  view.setUint32(listAt + 4, main.length, le);
  view.setUint32(listAt + ENTRY_SIZE + 4, gain.length, le);
  view.setUint32(listAt + ENTRY_SIZE + 8, main.length - mpf.base, le);
  return out;
}
