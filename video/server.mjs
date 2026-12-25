#!/usr/bin/env node
// The video page (spec, Phase 5 section 5.7) for the files of this computer:
//
//   node video/server.mjs [port]
//
// It can list folders and read videos, so it answers only this computer:
// - it listens on 127.0.0.1, and there is no setting to change that
// - the Host header must be a local name, so another site cannot reach it
//   through a name that points here
// - requests from the pages of other sites are refused
// - requests that change something need JSON and an extra header
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fromOtherSite } from '../server/metadata-routes.mjs';
import { SECURITY_HEADERS, serveStatic, STATIC_ROOT } from '../server/static-files.mjs';
import { FileError, listFolder, places } from './files.mjs';
import { compressVideo } from './pipeline.mjs';
import { probe } from './probe.mjs';
import { Queue } from './queue.mjs';
import { Scorer, stillImage } from './score.mjs';
import { withLocalTools } from './local-tools.mjs';
import { findTools } from './tools.mjs';

const PAGE_ROOT = fileURLToPath(new URL('./page', import.meta.url));
// The only files of the photo app the page uses.
const SHARED = /^\/shared\/(app\.css|fonts\/[\w.-]+)$/;
const MAX_BODY = 4 * 1024 * 1024;
const HEADERS = { ...SECURITY_HEADERS, 'Content-Security-Policy': SECURITY_HEADERS['Content-Security-Policy'].replace(" 'wasm-unsafe-eval'", '') };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sendJson(res, status, body) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const isLocalHost = (host, port) => ['localhost', '127.0.0.1', '[::1]'].some(name => host === `${name}:${port}`);

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '') || req.headers['x-video-tool'] !== '1') throw new HttpError(415, 'Send JSON from the video page.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request is not JSON.');
  }
}

// { start, end } with end included, null for the whole file, or undefined
// when the range lies outside the file.
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return start <= end && start < size ? { start, end } : undefined;
}

async function sendVideo(req, res, file) {
  const { size } = await stat(file).catch(() => { throw new HttpError(404, 'The file is no longer there.'); });
  const range = parseRange(req.headers.range, size);
  const headers = { ...HEADERS, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  if (range === undefined) return void res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// `still(file, frame)` returns a PNG. `tools` describes the programs.
export function createVideoServer({ queue, still, versions = {}, warnings = [] }) {
  const fileOf = (id, version) => {
    const job = queue.find(id);
    if (version === 'original') return job.input;
    return job.status === 'approved' ? job.output : queue.copyOf(job);
  };

  const actions = {
    add: ({ files }) => {
      if (!Array.isArray(files)) throw new HttpError(400, 'The list of files is missing.');
      return queue.add(files);
    },
    pause: ({ paused }) => queue.pause(paused === true),
    stop: ({ id }) => queue.stop(id),
    approve: ({ id }) => queue.approve(id),
    reject: ({ id }) => queue.reject(id),
    again: ({ id }) => queue.again(id),
    remove: ({ id }) => queue.remove(id),
  };

  async function api(req, res, url) {
    if (fromOtherSite(req)) throw new HttpError(403, 'Refused a request from another site.');
    const [, , route, id, version] = url.pathname.split('/');
    if (req.method === 'POST') {
      if (!Object.hasOwn(actions, route) || id) throw new HttpError(404, 'No such route.');
      const result = await actions[route](await readJson(req) ?? {});
      return sendJson(res, 200, { ...result, state: queue.state() });
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Use GET or POST.');
    if (route === 'state') return sendJson(res, 200, { ...queue.state(Number(url.searchParams.get('revision'))), versions, warnings });
    if (route === 'places') return sendJson(res, 200, places());
    if (route === 'folder') return sendJson(res, 200, await listFolder(url.searchParams.get('path')));
    if (['video', 'still'].includes(route) && ['original', 'copy'].includes(version)) {
      const file = fileOf(id, version);
      if (route === 'video') return await sendVideo(req, res, file);
      const image = await still(file, Number(url.searchParams.get('frame')));
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'image/png', 'Content-Length': image.length, 'Cache-Control': 'private, max-age=600' });
      return void res.end(image);
    }
    throw new HttpError(404, 'No such route.');
  }

  return createServer(async (req, res) => {
    try {
      if (!isLocalHost(req.headers.host, req.socket.localPort)) throw new HttpError(403, 'Open this page at http://localhost.');
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const shared = SHARED.exec(url.pathname);
      await serveStatic({ method: req.method, url: shared ? `/${shared[1]}` : url.pathname }, res, shared ? STATIC_ROOT : PAGE_ROOT);
    } catch (e) {
      if (res.headersSent) return void res.destroy();
      const known = e instanceof HttpError || e instanceof FileError;
      if (!known) console.error(`Video server error: ${e.message}`);
      req.resume();
      sendJson(res, e.status ?? (known ? 409 : 500), { message: known ? e.message : 'Something went wrong on the video server.' });
    }
  });
}

// Reads stills, and remembers the frame times of the last few files.
export function createStills(tools) {
  const known = new Map();
  return async (file, frame) => {
    const { mtimeMs, size } = await stat(file).catch(() => { throw new HttpError(404, 'The file is no longer there.'); });
    const key = `${file}|${mtimeMs}|${size}`;
    if (!known.has(key)) {
      const reading = probe(tools, file);
      reading.catch(() => known.delete(key));
      known.set(key, reading);
      if (known.size > 8) known.delete(known.keys().next().value);
    }
    const info = await known.get(key);
    if (!Number.isInteger(frame) || !info.frames[frame]) throw new HttpError(404, 'There is no such frame.');
    return stillImage(tools, file, info, info.frames[frame].time);
  };
}

async function main() {
  const port = Number(process.argv[2] || process.env.VIDEO_PORT || 8081);
  const tools = await findTools(withLocalTools());
  const scorer = new Scorer();
  const base = process.env.VIDEO_WORK_DIR || fileURLToPath(new URL('./.work', import.meta.url));
  const queue = new Queue({ dir: join(base, 'page'), compress: job => compressVideo({ tools, scorer, ...job }) });
  const server = createVideoServer({ queue, still: createStills(tools), versions: tools.versions, warnings: tools.warnings });
  // The port also makes sure that only one server uses the list.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }).catch(e => {
    throw new Error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. The video page may be open already at http://localhost:${port}/` : e.message);
  });
  await queue.load();
  tools.warnings.forEach(w => console.log(`Warning: ${w}`));
  console.log(`Video page: http://localhost:${port}/`);
  console.log('Press Ctrl+C to stop. The list is kept.');
  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await queue.close();
    await scorer.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(e => { console.error(e.message); process.exit(1); });
