// Compression turns a rotated photo upright, so the tags that describe its
// size and its built-in thumbnail have to follow (spec, Phase 4 ticket M06).
// Only these change: the image width and height tags in EXIF and XMP, and the
// EXIF thumbnail with its own size and orientation tags. Every edit is made
// in place, so each metadata block keeps its length. No camera tag is read or
// written.
//
// Bytes in, bytes out, no canvas, so the worker and the Node tests share it.

const EXIF_HEADER = 'Exif\0\0';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const TIFF_AT = 10; // marker, length and "Exif\0\0"
const SHORT = 3;
const LONG = 4;

function startsAt(bytes, at, text) {
  if (at + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

// The IFDs of an APP1 EXIF segment, as Map(tag -> { type, at }), where `at`
// is the value field. Null for anything that is not readable EXIF.
function readExif(segment) {
  const bytes = new Uint8Array(segment);
  if (!startsAt(bytes, 4, EXIF_HEADER) || bytes.length < TIFF_AT + 8) return null;
  const view = new DataView(segment, TIFF_AT);
  const order = view.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const le = order === 0x4949;
  const ifd = offset => {
    if (!offset || offset + 2 > view.byteLength) return null;
    const count = view.getUint16(offset, le);
    const end = offset + 2 + count * 12;
    if (end + 4 > view.byteLength) return null;
    const tags = new Map();
    for (let e = offset + 2; e < end; e += 12) tags.set(view.getUint16(e, le), { type: view.getUint16(e + 2, le), at: e + 8 });
    return { tags, next: view.getUint32(end, le) };
  };
  const get = (dir, tag) => {
    const t = dir && dir.tags.get(tag);
    if (!t) return null;
    if (t.type === SHORT) return view.getUint16(t.at, le);
    return t.type === LONG ? view.getUint32(t.at, le) : null;
  };
  const set = (dir, tag, value) => {
    const t = dir.tags.get(tag);
    if (t.type === SHORT) view.setUint16(t.at, value, le);
    else view.setUint32(t.at, value, le);
  };
  const ifd0 = ifd(view.getUint32(4, le));
  if (!ifd0) return null;
  return { bytes, view, get, set, ifd0, exif: ifd(get(ifd0, 0x8769)), ifd1: ifd(ifd0.next) };
}

// Swaps a width and height pair that holds exactly the stored size. A pair
// with other values was not describing this image, so it is left alone.
function swapPair(x, dir, widthTag, heightTag, { width, height }) {
  if (x.get(dir, widthTag) !== width || x.get(dir, heightTag) !== height) return;
  x.set(dir, widthTag, height);
  x.set(dir, heightTag, width);
}

const XMP_PAIRS = [['tiff:ImageWidth', 'tiff:ImageLength'], ['exif:PixelXDimension', 'exif:PixelYDimension']];

function swapXmp(segment, { width, height }) {
  const bytes = new Uint8Array(segment);
  if (!startsAt(bytes, 4, XMP_HEADER)) return;
  // One character per byte, so the text can be written back unchanged.
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const original = text;
  for (const [w, h] of XMP_PAIRS) {
    const find = (name, value) => new RegExp(`(${name}\\s*=\\s*["']|<${name}>)${value}(?=["'<])`);
    if (!find(w, width).test(text) || !find(h, height).test(text)) continue;
    // The two values trade places, so the total length stays the same.
    text = text.replace(find(w, width), `$1\u0000`).replace(find(h, height), `$1${width}`).replace(/(=\s*["']|>)\u0000(?=["'<])/, `$1${height}`);
  }
  if (text !== original) for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
}

// segments: the original's header segments, { marker, data }, edited in place.
// stored: the size in the original's frame header, before rotation.
export function swapSizeTags(segments, orientation, stored) {
  if (orientation < 5 || !stored) return;
  for (const seg of segments) {
    if (seg.marker !== 0xe1) continue;
    const x = readExif(seg.data);
    if (x) {
      swapPair(x, x.ifd0, 0x0100, 0x0101, stored);
      if (x.exif) swapPair(x, x.exif, 0xa002, 0xa003, stored);
    } else {
      swapXmp(seg.data, stored);
    }
  }
}

// The JPEG thumbnail in the EXIF block, or null: { segment, bytes }.
export function readThumbnail(segments, orientation) {
  for (const segment of segments) {
    if (segment.marker !== 0xe1) continue;
    const x = readExif(segment.data);
    if (!x || !x.ifd1) continue;
    const start = x.get(x.ifd1, 0x0201);
    const length = x.get(x.ifd1, 0x0202);
    if (!start || !length || start + length > x.view.byteLength) return null;
    // A thumbnail with its own, different orientation is not turned with the photo.
    const own = x.get(x.ifd1, 0x0112);
    if (own !== null && own !== orientation) return null;
    const bytes = x.bytes.slice(TIFF_AT + start, TIFF_AT + start + length);
    return bytes[0] === 0xff && bytes[1] === 0xd8 ? { segment, bytes } : null;
  }
  return null;
}

// Puts the turned thumbnail in the old one's place. `size` is the new one's
// width and height. Returns false when it does not fit.
export function writeThumbnail({ segment, bytes: old }, turned, size) {
  if (turned.length > old.length) return false;
  const x = readExif(segment.data);
  const at = TIFF_AT + x.get(x.ifd1, 0x0201);
  x.bytes.set(turned, at);
  x.bytes.fill(0, at + turned.length, at + old.length);
  x.set(x.ifd1, 0x0202, turned.length);
  if (x.get(x.ifd1, 0x0112) !== null) x.set(x.ifd1, 0x0112, 1);
  if (x.get(x.ifd1, 0x0100) !== null && x.get(x.ifd1, 0x0101) !== null) {
    x.set(x.ifd1, 0x0100, size.width);
    x.set(x.ifd1, 0x0101, size.height);
  }
  return true;
}
