// Builds an EXIF APP1 segment with size tags, camera tags and a thumbnail,
// for tests of rotated photos.
export function exifSegment({ orientation, width, height, thumbnail = null, thumbnailSize = [160, 120], le = true, thumbnailOrientation = null }) {
  const u16 = (b, v, at) => (le ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at));
  const u32 = (b, v, at) => (le ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at));
  const extra = [];
  const ifd = (at, entries, next) => {
    const b = Buffer.alloc(2 + entries.length * 12 + 4);
    u16(b, entries.length, 0);
    entries.forEach(([tag, type, value], i) => {
      const e = 2 + i * 12;
      u16(b, tag, e); u16(b, type, e + 2);
      if (type === 2) {
        const text = Buffer.from(`${value}\0`, 'latin1');
        u32(b, text.length, e + 4); u32(b, 400 + extra.length * 32, e + 8);
        extra.push(text);
      } else {
        u32(b, 1, e + 4);
        if (type === 3) u16(b, value, e + 8); else u32(b, value, e + 8);
      }
    });
    u32(b, next, b.length - 4);
    return [at, b];
  };
  const parts = [
    ifd(8, [[0x0100, 4, width], [0x0101, 4, height], [0x010f, 2, 'TestMaker'], [0x0110, 2, 'TestCam 5000'], [0x0112, 3, orientation], [0x8769, 4, 120]], thumbnail ? 200 : 0),
    ifd(120, [[0x8827, 3, 320], [0xa002, 4, width], [0xa003, 3, height]], 0),
  ];
  const thumbAt = 600;
  if (thumbnail) {
    parts.push(ifd(200, [[0x0100, 3, thumbnailSize[0]], [0x0101, 3, thumbnailSize[1]], ...(thumbnailOrientation ? [[0x0112, 3, thumbnailOrientation]] : []), [0x0201, 4, thumbAt], [0x0202, 4, thumbnail.length]], 0));
  }
  const tiff = Buffer.alloc(thumbAt + (thumbnail ? thumbnail.length : 0));
  tiff.write(le ? 'II' : 'MM', 0, 'latin1');
  u16(tiff, 42, 2); u32(tiff, 8, 4);
  for (const [at, b] of parts) b.copy(tiff, at);
  extra.forEach((t, i) => t.copy(tiff, 400 + i * 32));
  if (thumbnail) thumbnail.copy(tiff, thumbAt);
  const head = Buffer.from([0xff, 0xe1, 0, 0, ...Buffer.from('Exif\0\0', 'latin1')]);
  head.writeUInt16BE(tiff.length + 8, 2);
  return Buffer.concat([head, tiff]);
}

export function xmpSizeSegment(width, height) {
  const body = Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" tiff:ImageWidth="${width}" tiff:ImageLength="${height}"><exif:PixelXDimension>${width}</exif:PixelXDimension><exif:PixelYDimension>${height}</exif:PixelYDimension></rdf:Description></rdf:RDF></x:xmpmeta>`, 'latin1');
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

// `photo` with its own APP and COM segments replaced by `segments`.
export function withSegments(photo, segments) {
  let i = 2;
  while ((photo[i + 1] >= 0xe0 && photo[i + 1] <= 0xef) || photo[i + 1] === 0xfe) i += 2 + photo.readUInt16BE(i + 2);
  return Buffer.concat([photo.subarray(0, 2), ...segments, photo.subarray(i)]);
}
