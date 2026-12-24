// Checks a downloaded Immich original before the compressor sees it (A04,
// spec 10.2). Pure functions; crypto.subtle exists in browsers (secure
// contexts) and in Node, so unit tests run the same code.
//
// The download is refused when:
// - the response is not 200, or its type is HTML (a proxy error page);
// - its length differs from Content-Length or from Immich's recorded size;
// - its signature is not JPEG or PNG, or differs from Immich's MIME type;
// - Immich gave no checksum, or the SHA-1 of the bytes differs from it.

const HEX = /^[0-9a-f]{40}$/i;
const BASE64 = /^[A-Za-z0-9+/]{27}=$/;

// Immich reports the SHA-1 as base64; some tools print hex. Returns lowercase
// hex, or null when the text is neither.
export function checksumToHex(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (HEX.test(t)) return t.toLowerCase();
  if (BASE64.test(t)) {
    const bin = atob(t);
    return [...bin].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  }
  return null;
}

export async function sha1Hex(blob) {
  const digest = await crypto.subtle.digest('SHA-1', await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// The file type from the first bytes.
export function sniffType(bytes) {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  const head = new TextDecoder('ascii').decode(b.slice(0, 64)).trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml') || head.startsWith('{')) return 'text';
  return null;
}

const fail = (code, message) => ({ ok: false, code, message });

// response: { status, contentType, contentLength (number or null) }.
// expected: { checksum, bytes (number or null), mime, types }. types: what the
// file may be. Only the check of an uploaded file allows WebP.
export async function verifyOriginal(blob, response, expected) {
  if (response.status !== 200) return fail('http', `Immich answered ${response.status}.`);
  if (/^text\/html/i.test(response.contentType || '')) {
    return fail('html', 'The server sent a web page instead of the photo. A proxy error page is the usual cause.');
  }
  if (response.contentLength !== null && response.contentLength !== blob.size) {
    return fail('truncated', `The download stopped early: ${blob.size} of ${response.contentLength} bytes.`);
  }
  if (expected.bytes !== null && expected.bytes !== undefined && expected.bytes !== blob.size) {
    return fail('size', `The file has ${blob.size} bytes, but Immich records ${expected.bytes}.`);
  }
  const type = sniffType(new Uint8Array(await blob.slice(0, 64).arrayBuffer()));
  if (type === 'text') return fail('html', 'The server sent text instead of the photo.');
  if (!(expected.types ?? ['image/jpeg', 'image/png']).includes(type)) return fail('type', 'The file is not a JPEG or PNG.');
  if (expected.mime && expected.mime !== type) {
    return fail('type', `Immich records ${expected.mime}, but the file is ${type}.`);
  }
  const want = checksumToHex(expected.checksum);
  if (!want) return fail('checksum-missing', 'Immich gave no usable checksum, so the download cannot be verified.');
  const got = await sha1Hex(blob);
  if (got !== want) return fail('checksum', 'The SHA-1 of the downloaded bytes differs from the checksum Immich records.');
  return { ok: true, type, sha1: got, bytes: blob.size };
}
