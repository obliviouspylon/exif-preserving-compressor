// Passes one browser request through to Immich (spec, Phase 3 §4.1).
//
// - Only routes on the client's allowlist (static/js/immich/routes.js) go
//   through. Anything else gets 404 without contacting Immich.
// - Only x-api-key, Accept, Content-Type, Content-Length, User-Agent and
//   x-immich-checksum are forwarded. Cookies never are.
// - Only the upload route takes a file, and nothing here repeats a request.
// - Only one asset at a time can go to the trash, never for good.
// - The key is never logged, stored or put in a message.
// - Redirects are not followed. Bodies are streamed both ways.
import { Readable } from 'node:stream';
import { matchRoute } from '../static/js/immich/routes.js';
import { SECURITY_HEADERS } from './static-files.mjs';

export const PREFIX = '/api/immich';
const FORWARD_REQUEST = ['x-api-key', 'accept', 'content-type', 'content-length', 'user-agent', 'x-immich-checksum'];
const FORWARD_RESPONSE = ['content-type', 'content-length', 'content-disposition', 'retry-after'];
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 1024 ** 3;

const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO',
]);

const MESSAGES = {
  'not-configured': 'The photo server has no IMMICH_URL, so it cannot reach Immich. Whoever runs the server must set it.',
  network: 'The photo server could not reach Immich at its configured address. Immich may be down, or IMMICH_URL may be wrong.',
  timeout: 'Immich did not answer the photo server in time.',
  tls: "The photo server refused Immich's HTTPS certificate. Check the certificate, or use Immich's internal HTTP address in IMMICH_URL.",
  redirect: 'Immich answered with a redirect. The photo server does not follow redirects. Check IMMICH_URL, including any path.',
};

const json = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(text);
};

export const failure = (res, kind, status = 502) => json(res, status, { kind, message: MESSAGES[kind] });

export function errorKind(err) {
  if (err?.name === 'TimeoutError') return 'timeout';
  const code = err?.cause?.code || err?.code;
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'ETIMEDOUT') return 'timeout';
  if (TLS_CODES.has(code) || /certificate|SSL|TLS/i.test(err?.cause?.message || '')) return 'tls';
  return 'network';
}

// A request that changes something must carry the API key header. A page on
// another site cannot add that header without a CORS preflight, which this
// server never answers. The request must also not say it comes from another
// site. Firefox and WebKit send `Origin: null` under the no-referrer policy
// this server sets, so Sec-Fetch-Site, which all three browsers send, decides
// when present, and a null origin decides nothing.
function crossSite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  if (req.headers['x-api-key'] === undefined) return true;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site !== 'same-origin';
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// With force: true, or with force left to its default, Immich may delete for
// good. Returns a newly written body, so Immich reads exactly what was
// checked here, or null.
function trashBody(body) {
  try {
    const { ids, force, ...rest } = JSON.parse(body);
    if (force !== false || !Array.isArray(ids) || ids.length !== 1 || Object.keys(rest).length) return null;
    return Buffer.from(JSON.stringify({ ids, force: false }));
  } catch {
    return null;
  }
}

// immich: the parsed IMMICH_URL from config.mjs. fetchImpl: for tests.
export async function proxyImmich(req, res, immich, { fetchImpl = fetch } = {}) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.slice(PREFIX.length);
  const route = matchRoute(req.method, path);
  if (!route) return json(res, 404, { kind: 'not-allowed', message: 'The photo server does not pass this request to Immich.' });
  if (crossSite(req)) return json(res, 403, { kind: 'cross-site', message: 'Refused a request from another site.' });
  if (!immich?.ok) return failure(res, 'not-configured');

  const headers = {};
  for (const name of FORWARD_REQUEST) if (req.headers[name] !== undefined) headers[name] = req.headers[name];

  let body;
  if (route === 'upload') {
    const size = Number(req.headers['content-length']);
    if (!/^multipart\/form-data\b/i.test(req.headers['content-type'] || '')) {
      return json(res, 415, { kind: 'invalid-request', message: 'An upload must be a form with a file.' });
    }
    if (!Number.isSafeInteger(size) || size <= 0) return json(res, 411, { kind: 'invalid-request', message: 'An upload must say its size.' });
    if (size > MAX_UPLOAD_BYTES) return json(res, 413, { kind: 'invalid-request', message: 'The upload is larger than 1 GB.' });
    body = Readable.toWeb(req);
  } else if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return json(res, 415, { kind: 'invalid-request', message: 'Only JSON request bodies are passed to Immich.' });
    }
    body = await readJsonBody(req);
    if (body === null) return json(res, 413, { kind: 'invalid-request', message: 'The request body is larger than 1 MB.' });
    if (route === 'trashAsset') body = trashBody(body);
    if (body === null) {
      return json(res, 400, { kind: 'invalid-request', message: 'The photo server only moves one photo at a time to the trash, and never deletes for good.' });
    }
    headers['content-length'] = String(body.length);
  }

  // Stop the call to Immich if the browser goes away first.
  const controller = new AbortController();
  const stop = () => controller.abort();
  res.on('close', stop);

  let upstream;
  try {
    upstream = await fetchImpl(`${immich.apiBase}${path}${url.search}`, {
      method: req.method,
      headers,
      body,
      ...(route === 'upload' ? { duplex: 'half' } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (err) {
    res.off('close', stop);
    if (controller.signal.aborted) return;
    return failure(res, errorKind(err));
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    res.off('close', stop);
    upstream.body?.cancel().catch(() => {});
    return failure(res, 'redirect');
  }

  // The headers of the other answers too: opened as a page, an original from
  // Immich must not run anything on this origin.
  const out = { 'Cache-Control': 'no-store', ...SECURITY_HEADERS };
  for (const name of FORWARD_RESPONSE) {
    const value = upstream.headers.get(name);
    if (value !== null) out[name] = value;
  }
  // fetch decodes a compressed body, so the original length no longer applies.
  if (upstream.headers.get('content-encoding')) delete out['content-length'];
  res.writeHead(upstream.status, out);
  if (!upstream.body || req.method === 'HEAD') {
    res.off('close', stop);
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  stream.on('end', () => res.off('close', stop));
}
