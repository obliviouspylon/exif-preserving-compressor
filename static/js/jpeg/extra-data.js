// A JPEG can hold more after its main image: an Ultra HDR gain map, preview
// images, a depth map, the video of a motion photo, a Samsung trailer. All of
// it is copied into the compressed file, byte for byte and in the same order,
// without needing to know what it is.
//
// Two things need care. The MPF index (APP2 "MPF") in the header holds the
// position of the extra images, which moves when the main image changes size.
// And the extra images of a rotated photo have to be turned upright with it;
// the caller does that and passes the new bytes in.
//
// Bytes in, bytes out, no canvas, so the worker and the Node tests share it.

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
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

export function exifOrientation(bytes) {
  const seg = headerSegments(bytes).find(s => s.marker === 0xe1 && startsWith(s.data, 'Exif\0\0'));
  const ifd = seg && readIfd(seg.data.subarray(6));
  const at = ifd && ifd.entries.get(0x0112);
  const value = at ? ifd.view.getUint16(at + 8, ifd.le) : 1;
  return value >= 1 && value <= 8 ? value : 1;
}

// Where the main image ends, just after its EOI marker, or 0 when the file
// has none. Inside scan data, FF is followed by 00 or a restart marker.
function mainImageEnd(bytes) {
  let i = 2;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return 0;
    const marker = bytes[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd9) return i + 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (i + 4 > bytes.length) return 0;
    const isScan = marker === 0xda;
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    if (!isScan) continue;
    while (i + 1 < bytes.length) {
      if (bytes[i] === 0xff && bytes[i + 1] !== 0 && bytes[i + 1] !== 0xff && !(bytes[i + 1] >= 0xd0 && bytes[i + 1] <= 0xd7)) break;
      i++;
    }
  }
  return 0;
}

// What an original JPEG holds after its main image, or null for nothing:
// { tail, orientation, images }. `images` are the JPEGs in the tail that the
// MPF index lists: { start, size, bytes }, start counted in the tail.
// `orientation` is the photo's EXIF orientation, which applies to them too.
export function readExtraData(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const mainEnd = mainImageEnd(bytes);
  if (!mainEnd || mainEnd === bytes.length) return null;
  const tail = bytes.slice(mainEnd);
  const mpf = readMpf(bytes);
  const images = [];
  let free = 0;
  const listed = mpf ? mpf.images.slice(1).filter(e => e.offset).map(e => ({ start: mpf.base + e.offset - mainEnd, size: e.size })) : [];
  for (const { start, size } of listed.sort((a, b) => a.start - b.start)) {
    if (start < free || start + size > tail.length || tail[start] !== 0xff || tail[start + 1] !== 0xd8) continue;
    images.push({ start, size, bytes: tail.slice(start, start + size) });
    free = start + size;
  }
  return { mainEnd, base: mpf && mpf.base, tail, orientation: exifOrientation(bytes), images };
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

// Corrects the sizes the main image's XMP (GContainer) gives for images whose
// size changed. `sizes` maps an old size to the new one. Returns the same
// array when nothing has to change.
function updateContainerXmp(jpeg, sizes) {
  if (!sizes.size) return jpeg;
  for (const seg of headerSegments(jpeg)) {
    if (seg.marker !== 0xe1 || !startsWith(seg.data, XMP_HEADER)) continue;
    const text = latin1(seg.data);
    const next = text.replace(/<[\w.-]+:Item\s[^>]*>/g, item =>
      item.replace(/(:Length\s*=\s*["'])(\d+)/, (all, head, size) => (sizes.has(Number(size)) ? head + sizes.get(Number(size)) : all)));
    if (next === text) continue;
    const length = next.length + 2;
    if (length > 0xffff) throw new Error('The photo\'s XMP has no room for the new size of an extra image');
    const out = new Uint8Array(jpeg.length + next.length - text.length);
    out.set(jpeg.subarray(0, seg.start));
    out.set([0xff, 0xe1, length >> 8, length & 0xff], seg.start);
    for (let i = 0; i < next.length; i++) out[seg.start + 4 + i] = next.charCodeAt(i);
    out.set(jpeg.subarray(seg.end), seg.start + 4 + next.length);
    return out;
  }
  return jpeg;
}

// M05: the picture of `jpeg` under the metadata of `reference`, both made
// from the same original. Every APP and COM segment comes from the reference.
// The MPF index then describes the new layout, because a header of another
// length moves everything after it.
export function replaceHeader(jpeg, reference) {
  const kept = headerSegments(reference).filter(isMetadata);
  const own = headerSegments(jpeg);
  const first = own.findIndex(s => !isMetadata(s));
  if (first === -1) throw new Error('The JPEG has no image data');
  // The compressor writes all metadata before the image tables.
  if (own.slice(first).some(isMetadata)) throw new Error('The JPEG has metadata between its image tables');
  const from = own[first].start;
  const length = kept.reduce((n, s) => n + s.end - s.start, 2);
  const out = new Uint8Array(length + jpeg.length - from);
  out.set([0xff, 0xd8]);
  let at = 2;
  for (const s of kept) { out.set(reference.subarray(s.start, s.end), at); at += s.end - s.start; }
  out.set(jpeg.subarray(from), at);

  const before = readMpf(jpeg);
  const after = readMpf(out);
  if (before && after && before.images.length === after.images.length) {
    const moved = length - from;
    before.images.forEach(({ size, offset }, i) => {
      const entry = after.listAt + i * ENTRY_SIZE;
      after.view.setUint32(entry + 4, i === 0 ? size + moved : size, after.le);
      after.view.setUint32(entry + 8, offset ? before.base + offset + moved - after.base : 0, after.le);
    });
  }
  return out;
}

// ExifTool moves the MPF offsets when it changes a photo's metadata, but it
// leaves the main image's size at the old value. Corrects that size in
// `written`, in place, by as much as the main image grew or shrank since
// `source`. Returns true when it changed the bytes.
export function correctMainSize(source, written) {
  const before = readMpf(source);
  const after = readMpf(written);
  if (!before || !after || after.images[0].size !== before.images[0].size) return false;
  const moved = mainImageEnd(written) - mainImageEnd(source);
  if (!moved) return false;
  after.view.setUint32(after.listAt + 4, before.images[0].size + moved, after.le);
  return true;
}

const isMetadata = s => (s.marker >= 0xe0 && s.marker <= 0xef) || s.marker === 0xfe;

// Puts the original's extra data after `jpeg`, the new main image with the
// original's header segments. `turned` maps an entry of extra.images to its
// new bytes; images without one are copied. Index entries that point outside
// the original file move along and stay as wrong as they were.
export function attachExtraData(jpeg, extra, turned = new Map()) {
  const sizes = new Map();
  const parts = [];
  let from = 0;
  for (const image of extra.images) {
    const bytes = turned.get(image);
    if (!bytes) continue;
    if (bytes.length !== image.size) sizes.set(image.size, bytes.length);
    parts.push(extra.tail.subarray(from, image.start), bytes);
    from = image.start + image.size;
  }
  parts.push(extra.tail.subarray(from));

  const main = updateContainerXmp(jpeg, sizes);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, main.length));
  out.set(main);
  let at = main.length;
  for (const p of parts) { out.set(p, at); at += p.length; }

  const mpf = readMpf(out);
  if (!mpf) return out;
  const { view, le, listAt } = mpf;
  mpf.images.forEach(({ size, offset }, i) => {
    const entry = listAt + i * ENTRY_SIZE;
    if (i === 0) {
      view.setUint32(entry + 4, main.length, le);
      return;
    }
    const start = extra.base + offset - extra.mainEnd;
    if (!offset || start < 0) return;
    let moved = start;
    for (const image of extra.images) {
      const bytes = turned.get(image);
      if (!bytes) continue;
      if (image.start < start) moved += bytes.length - image.size;
      else if (image.start === start && image.size === size) view.setUint32(entry + 4, bytes.length, le);
    }
    view.setUint32(entry + 8, main.length + moved - mpf.base, le);
  });
  return out;
}
