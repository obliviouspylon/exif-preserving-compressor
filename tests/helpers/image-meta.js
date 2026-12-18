// Small, dependency-free readers for JPEG and PNG structure, used by tests to
// check what the compressor wrote. They read; they never modify.

export function jpegSegments(buf) {
  const b = Buffer.from(buf);
  if (b.readUInt16BE(0) !== 0xffd8) throw new Error('not a JPEG');
  const segments = [];
  let off = 2;
  while (off + 4 <= b.length) {
    if (b[off] !== 0xff) break;
    const marker = b[off + 1];
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      off += 2;
      continue;
    }
    const length = b.readUInt16BE(off + 2);
    segments.push({ marker, start: off, data: b.subarray(off + 4, off + 2 + length) });
    if (marker === 0xda) break; // scan data follows
    off += 2 + length;
  }
  return segments;
}

const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');

export function exifSegment(buf) {
  return jpegSegments(buf).find(s => s.marker === 0xe1 && s.data.subarray(0, 6).equals(EXIF_HEADER));
}

export function xmpText(buf) {
  const seg = jpegSegments(buf).find(s => s.marker === 0xe1 && s.data.subarray(0, XMP_HEADER.length).equals(XMP_HEADER));
  return seg ? seg.data.subarray(XMP_HEADER.length).toString('utf8') : null;
}

// Reads IFD0 tags from an APP1 Exif segment. Returns a Map of tag to the raw
// value: a number for SHORT/LONG, a string for ASCII.
export function exifIfd0(buf) {
  const seg = exifSegment(buf);
  if (!seg) return null;
  const t = seg.data.subarray(6);
  const le = t.toString('latin1', 0, 2) === 'II';
  const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const ifd = u32(4);
  const count = u16(ifd);
  const tags = new Map();
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    const tag = u16(e);
    const type = u16(e + 2);
    const n = u32(e + 4);
    if (type === 3) tags.set(tag, u16(e + 8));
    else if (type === 4) tags.set(tag, u32(e + 8));
    else if (type === 2) {
      const at = n <= 4 ? e + 8 : u32(e + 8);
      tags.set(tag, t.toString('latin1', at, at + n).replace(/\0+$/, ''));
    }
  }
  return tags;
}

export function exifOrientation(buf) {
  const tags = exifIfd0(buf);
  return tags ? tags.get(0x0112) ?? null : null;
}

export function xmpOrientation(buf) {
  const text = xmpText(buf);
  if (!text) return null;
  const m = text.match(/tiff:Orientation(?:="|>)(\d)/);
  return m ? Number(m[1]) : null;
}

export function hasIccProfile(buf) {
  return jpegSegments(buf).some(s => s.marker === 0xe2 && s.data.toString('latin1', 0, 12) === 'ICC_PROFILE\0');
}

// Width and height from the SOF marker (stored pixel grid, before orientation).
export function jpegSize(buf) {
  const sof = jpegSegments(buf).find(s => s.marker >= 0xc0 && s.marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(s.marker));
  return { width: sof.data.readUInt16BE(3), height: sof.data.readUInt16BE(1) };
}

export function pngChunks(buf) {
  const b = Buffer.from(buf);
  if (!b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new Error('not a PNG');
  }
  const chunks = [];
  let off = 8;
  while (off + 12 <= b.length) {
    const length = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    chunks.push({ type, data: b.subarray(off + 8, off + 8 + length) });
    off += 12 + length;
  }
  return chunks;
}
