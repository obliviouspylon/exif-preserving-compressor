// ---------------------------------
// OPTIMIZER FORMAT AND METADATA CHECK (Phase 2, O02)
// ---------------------------------
// Fail-closed check of one candidate's final bytes against its original,
// before any scoring: same format, and every metadata block of the original
// still present. Pure functions on ArrayBuffers, so the unit tests run them in
// Node on real fixture files.
//
// JPEG: each APP1 to APP15 and COM segment of the original must appear in the
// candidate with the same marker and length. The compressor resets EXIF and
// XMP orientation in place, which keeps the length, so a length match is the
// right test. APP0 (JFIF) is the encoder's own and is not compared.
// PNG: the original's text, ICC, EXIF and pHYs chunks must appear in the
// candidate. sRGB, gAMA and cHRM are left out: the compressor drops an sRGB
// chunk that conflicts with gAMA on purpose (Phase 0).
// A PNG converted to JPEG or WebP (PL02): only the new format is checked
// here. The worker reads every mapped metadata block back before it returns
// the file (js/png/convert.js), and a file that fails never reaches a trial.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_KEPT_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'iCCP', 'eXIf', 'pHYs']);

export function sniffType(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length === 8 && PNG_SIGNATURE.every((v, i) => b[i] === v)) return 'image/png';
  return null;
}

function sniffWebp(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 12));
  const text = String.fromCharCode(...b);
  return text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
}

// APP1 to APP15 and COM segments before the image data, as "marker:length".
export function jpegMetadataSegments(buffer) {
  const v = new DataView(buffer);
  const out = [];
  let i = 2;
  while (i + 4 <= v.byteLength) {
    if (v.getUint8(i) !== 0xff) break;
    const marker = v.getUint8(i + 1);
    if (marker === 0xff) { i++; continue; } // fill byte
    if (marker === 0xda || marker === 0xd9) break; // image data or end
    const len = v.getUint16(i + 2);
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) out.push(`${marker.toString(16)}:${len}`);
    i += 2 + len;
  }
  return out;
}

export function pngChunkTypes(buffer) {
  const v = new DataView(buffer);
  const out = [];
  let i = 8;
  while (i + 8 <= v.byteLength) {
    const len = v.getUint32(i);
    const type = String.fromCharCode(v.getUint8(i + 4), v.getUint8(i + 5), v.getUint8(i + 6), v.getUint8(i + 7));
    out.push(type);
    if (type === 'IEND') break;
    i += 12 + len;
  }
  return out;
}

// Returns null when the candidate passes, otherwise the reason it fails.
export function formatFailure(originalBuffer, candidateBuffer, expectedType = null) {
  const type = sniffType(originalBuffer);
  const candidateType = sniffType(candidateBuffer);
  if (!type) return 'Original is neither JPEG nor PNG';
  if (expectedType && expectedType !== type) {
    if (type !== 'image/png') return `Only a PNG can be converted, not ${type}`;
    const got = candidateType || sniffWebp(candidateBuffer);
    return got === expectedType ? null : `Output is ${got || 'not an image'}, expected ${expectedType}`;
  }
  if (candidateType !== type) return `Output is ${candidateType || 'not an image'}, expected ${type}`;
  if (type === 'image/jpeg') {
    const have = jpegMetadataSegments(candidateBuffer);
    for (const seg of jpegMetadataSegments(originalBuffer)) {
      const at = have.indexOf(seg);
      if (at === -1) return `Metadata segment ${seg.split(':')[0].toUpperCase()} (${seg.split(':')[1]} bytes) missing from the output`;
      have.splice(at, 1); // each original segment needs its own match
    }
  } else {
    const have = new Set(pngChunkTypes(candidateBuffer));
    for (const t of pngChunkTypes(originalBuffer)) {
      if (PNG_KEPT_CHUNKS.has(t) && !have.has(t)) return `PNG chunk ${t} missing from the output`;
    }
  }
  return null;
}
