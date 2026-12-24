// POST /api/metadata/read and POST /api/metadata/write (spec, Phase 4
// section 4.2, ticket M01b). They need no Immich key: they see only the bytes
// the browser sends, and they keep nothing.
//
// read:  the file as the body (image/jpeg, image/png,
//        image/webp or application/octet-stream). Answers JSON { type, tags,
//        imageDataSha256, warnings }.
// write: multipart/form-data with `file` and `tags`, a JSON object of tag
//        names and values (server/metadata.mjs, ALLOWED_TAGS). Answers the
//        written file.
import { MAX_FILE_BYTES, MetadataError } from './metadata.mjs';
import { SECURITY_HEADERS } from './static-files.mjs';

export const METADATA_PREFIX = '/api/metadata';
// Multipart adds its boundaries and the tags field to the file.
const MAX_BODY_BYTES = MAX_FILE_BYTES + 1024 * 1024;
const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'];

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

// Another site's page cannot read the answers (no CORS headers), but it could
// still make the server work. Sec-Fetch-Site decides when the browser sends
// it; otherwise a real Origin must match. Firefox and WebKit send
// `Origin: null` under this server's no-referrer policy.
export function fromOtherSite(req) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site !== 'same-origin' && site !== 'none';
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

async function readBody(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (declared > limit) throw new MetadataError(413, 'too-large', `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new MetadataError(413, 'too-large', `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const mediaType = req => String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();

async function handleRead(req, res, engine) {
  if (!FILE_TYPES.includes(mediaType(req))) throw new MetadataError(415, 'unsupported-type', 'Send the file itself as image/jpeg, image/png, image/webp or application/octet-stream.');
  const bytes = await readBody(req, MAX_FILE_BYTES);
  sendJson(res, 200, await engine.read(bytes));
}

async function handleWrite(req, res, engine) {
  if (mediaType(req) !== 'multipart/form-data') throw new MetadataError(415, 'unsupported-type', 'Send multipart/form-data with the fields file and tags.');
  const body = await readBody(req, MAX_BODY_BYTES);
  let form;
  try {
    form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  } catch {
    throw new MetadataError(400, 'bad-request', 'The form could not be read.');
  }
  const file = form.get('file');
  const tagsText = form.get('tags');
  if (!file || typeof file === 'string' || typeof tagsText !== 'string') throw new MetadataError(400, 'bad-request', 'The form needs the fields file and tags.');
  let tags;
  try {
    tags = JSON.parse(tagsText);
  } catch {
    throw new MetadataError(400, 'bad-tags', 'The tags field is not JSON.');
  }
  const result = await engine.write(Buffer.from(await file.arrayBuffer()), tags);
  res.writeHead(200, { 'Content-Type': result.type, 'Content-Length': result.bytes.length, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(result.bytes);
}

// Handles a request under /api/metadata. `exiftool` is the start-up check;
// `engine` is null when ExifTool is not available.
export async function handleMetadata(req, res, path, { engine, exiftool }) {
  const route = path.slice(METADATA_PREFIX.length);
  if (route !== '/read' && route !== '/write') return sendJson(res, 404, { kind: 'not-found', message: 'No such route.' });
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', ...SECURITY_HEADERS });
    return void res.end();
  }
  try {
    if (fromOtherSite(req)) throw new MetadataError(403, 'cross-site', 'Refused a request from another site.');
    if (!engine) throw new MetadataError(503, 'exiftool-unavailable', exiftool?.message || 'ExifTool is not available on the photo server.');
    await (route === '/read' ? handleRead(req, res, engine) : handleWrite(req, res, engine));
  } catch (err) {
    if (!(err instanceof MetadataError)) throw err;
    // Drain what the client is still sending, so it reads the answer.
    req.resume();
    sendJson(res, err.status, { kind: err.kind, message: err.message });
  }
}
