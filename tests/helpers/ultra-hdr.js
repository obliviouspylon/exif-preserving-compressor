// Builds small Ultra HDR JPEGs from two ordinary ones: EXIF orientation, a
// GContainer XMP, an MPF index and a gain map with its own hdrgm XMP.
import { jpegSegments } from './image-meta.js';

function segment(marker, data) {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
}

const xmpSegment = body => segment(0xe1, Buffer.from(
  `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta>`, 'latin1'));

function exif(orientation) {
  const t = Buffer.alloc(26);
  t.write('II*\0', 0, 'latin1');
  t.writeUInt32LE(8, 4);
  t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18);
  return segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]));
}

// images: [{ size, offset }]
function mpf(images, le) {
  const n = images.length;
  const t = Buffer.alloc(50 + n * 16);
  const u16 = (v, at) => (le ? t.writeUInt16LE(v, at) : t.writeUInt16BE(v, at));
  const u32 = (v, at) => (le ? t.writeUInt32LE(v, at) : t.writeUInt32BE(v, at));
  t.write(le ? 'II' : 'MM', 0, 'latin1');
  u16(42, 2); u32(8, 4); u16(3, 8);
  u16(0xb000, 10); u16(7, 12); u32(4, 14); t.write('0100', 18, 'latin1');
  u16(0xb001, 22); u16(4, 24); u32(1, 26); u32(n, 30);
  u16(0xb002, 34); u16(7, 36); u32(n * 16, 38); u32(50, 42);
  images.forEach((img, i) => {
    u32(i === 0 ? 0x030000 : 0, 50 + i * 16);
    u32(img.size, 54 + i * 16);
    u32(img.offset, 58 + i * 16);
  });
  return segment(0xe2, Buffer.concat([Buffer.from('MPF\0', 'latin1'), t]));
}

export function gainMapJpeg(jpeg) {
  const xmp = xmpSegment('<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2.3"/>');
  return Buffer.concat([jpeg.subarray(0, 2), xmp, jpeg.subarray(2)]);
}

// `preview` is an ordinary extra image stored between the photo and the gain
// map. `trailer` is other data after everything. ExifTool 13.70 cannot read an
// `Item:Padding` on the first item alone, so its tests turn padding off.
export function ultraHdr(photo, gain, { orientation = 1, le = true, preview = null, trailer = Buffer.alloc(0), padding = true } = {}) {
  const item = (semantic, extra) => `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="${semantic}" Item:Mime="image/jpeg"${extra}/></rdf:li>`;
  const xmp = xmpSegment('<rdf:Description rdf:about="" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"><Container:Directory><rdf:Seq>'
    + item('Primary', padding ? ' Item:Padding="12"' : '') + item('GainMap', ` Item:Length="${gain.length}"`)
    + '</rdf:Seq></Container:Directory></rdf:Description>');
  const extras = preview ? [preview, gain] : [gain];
  const before = Buffer.concat([photo.subarray(0, 2), exif(orientation), xmp]);
  const indexSize = mpf([{}, ...extras].map(() => ({ size: 0, offset: 0 })), le).length;
  const mainSize = before.length + indexSize + photo.length - 2;
  const base = before.length + 8;
  const images = [{ size: mainSize, offset: 0 }];
  const gap = padding ? 12 : 0;
  let at = mainSize + gap;
  for (const e of extras) {
    images.push({ size: e.length, offset: at - base });
    at += e.length;
  }
  return Buffer.concat([before, mpf(images, le), photo.subarray(2), Buffer.alloc(gap), ...extras, trailer]);
}

// The MPF index as a reader sees it: [{ size, start }], start in the file.
export function mpfImages(buf) {
  const seg = jpegSegments(buf).find(s => s.marker === 0xe2 && s.data.toString('latin1', 0, 4) === 'MPF\0');
  const base = seg.start + 8;
  const t = seg.data.subarray(4);
  const le = t.toString('latin1', 0, 2) === 'II';
  const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const ifd = u32(4);
  const value = {};
  for (let i = 0; i < u16(ifd); i++) value[u16(ifd + 2 + i * 12)] = { count: u32(ifd + 6 + i * 12), value: u32(ifd + 10 + i * 12) };
  const n = value[0xb001].value;
  if (value[0xb002].count !== n * 16) throw new Error('MPF entry list and image count disagree');
  return Array.from({ length: n }, (_, i) => {
    const e = value[0xb002].value + i * 16;
    const offset = u32(e + 8);
    return { size: u32(e + 4), start: offset ? base + offset : 0 };
  });
}
