#!/usr/bin/env node
// The video page (spec, Phase 5 section 5.7) for the files of this computer:
//
//   node video/server.mjs [port]
//
// With IMMICH_URL set, each user can also sign in to Immich and choose videos
// from there (immich.mjs).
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
import { parseImmichUrl } from '../server/config.mjs';
import { fromOtherSite } from '../server/metadata-routes.mjs';
import { VIDEO_APP_ID } from '../server/video-status.mjs';
import { SECURITY_HEADERS, serveStatic, STATIC_ROOT } from '../server/static-files.mjs';
import { UUID } from '../static/js/immich/routes.js';
import { downloadOriginal } from './download.mjs';
import { FileError, listFolder, places, uploadName } from './files.mjs';
import { NO_COOKIE, sessionCookie, Sessions, SignInError, videoReason } from './immich.mjs';
import { compressVideo } from './pipeline.mjs';
import { probe } from './probe.mjs';
import { Queue } from './queue.mjs';
import { Scorer, stillImage } from './score.mjs';
import { withLocalTools } from './local-tools.mjs';
import { Replacements } from './replace.mjs';
import { ReturnedOriginals } from './returned.mjs';
import { findTools } from './tools.mjs';

const PAGE_ROOT = fileURLToPath(new URL('./page', import.meta.url));
// The only files of the photo app the page uses.
const SHARED = /^\/shared\/(app\.css|fonts\/[\w.-]+)$/;
const MAX_BODY = 4 * 1024 * 1024;
const HEADERS = { ...SECURITY_HEADERS, 'Content-Security-Policy': SECURITY_HEADERS['Content-Security-Policy'].replace(" 'wasm-unsafe-eval'", '') };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { ...HEADERS, ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// The plain name is for browsers that do not read the encoded one.
const attachment = name => `attachment; filename="${name.replace(/[^\w .()-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`;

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

async function sendVideo(req, res, file, more = {}) {
  const { size } = await stat(file).catch(() => { throw new HttpError(404, 'The file is no longer there.'); });
  const range = parseRange(req.headers.range, size);
  const headers = { ...HEADERS, ...more, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  if (range === undefined) return void res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// `still(file, frame)` returns a PNG. `tools` describes the programs.
// `sessions` holds the sign-ins to Immich.
export function createVideoServer({ queue, still, versions = {}, warnings = [], sessions = new Sessions({ immich: parseImmichUrl('') }), replacements = new Replacements({ queue, sessions }), returned = new ReturnedOriginals({ sessions, replacements }) }) {
  const fileOf = (job, version) => {
    if (version === 'original') return queue.originalOf(job);
    return job.status === 'approved' && !job.owner ? job.output : queue.copyOf(job);
  };
  const immichState = session => ({
    configured: sessions.immich.ok,
    url: sessions.immich.display ?? null,
    message: sessions.immich.message ?? null,
    replacing: !!session && replacements.isBusy(session.userId),
    account: session && { canReplace: session.mode === 'replace', name: session.name, version: session.version, warnings: session.warnings },
  });
  const stateFor = (session, revision) => ({ ...queue.state(revision, session?.userId ?? null), immich: immichState(session) });
  const signedIn = session => { if (!session) throw new SignInError('Sign in to Immich first.'); return session; };

  // Reads each video again, so the page cannot name another file or size.
  async function addFromImmich(ids, session) {
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every(id => UUID.test(String(id)))) throw new HttpError(400, 'The list of videos is not valid.');
    const videos = await sessions.read(session, ids);
    const gone = ids.length - videos.length;
    const result = await queue.addFromImmich(videos.map(a => ({ id: a.id, name: a.originalFileName, size: a.exifInfo?.fileSizeInByte, reason: videoReason(a, session.userId) })), session.userId);
    if (gone) result.skipped.push({ name: `${gone} ${gone === 1 ? 'video' : 'videos'}`, reason: 'No longer in Immich.' });
    return result;
  }

  const actions = {
    add: ({ files }) => {
      if (!Array.isArray(files)) throw new HttpError(400, 'The list of files is missing.');
      return queue.add(files);
    },
    pause: ({ paused }) => queue.pause(paused === true),
    stop: ({ id }, session) => queue.stop(id, session?.userId),
    approve: ({ id }, session) => queue.approve(id, session?.userId),
    reject: ({ id }, session) => queue.reject(id, session?.userId),
    again: ({ id }, session) => queue.again(id, session?.userId),
    remove: ({ id, lastCopy }, session) => queue.remove(id, session?.userId, { lastCopy: lastCopy === true }),
    replace: ({ ids }, session) => {
      if (!Array.isArray(ids) || ids.length > 1000) throw new HttpError(400, 'The list of videos is not valid.');
      return replacements.start(signedIn(session), ids);
    },
    'give-up': ({ id }, session) => replacements.giveUp(signedIn(session), id),
    'stop-replacing': (_, session) => replacements.stop(signedIn(session).userId),
    restore: ({ id }, session) => replacements.restore(signedIn(session), id),
    'find-returned': (_, session) => returned.find(signedIn(session)),
    'stop-returned': (_, session) => returned.stop(signedIn(session)),
    'move-returned': ({ ids }, session) => {
      if (!Array.isArray(ids)) throw new HttpError(400, 'The list of videos is not valid.');
      return returned.move(signedIn(session), ids);
    },
    'add-immich': ({ ids }, session) => addFromImmich(ids, signedIn(session)),
  };

  async function api(req, res, url) {
    if (fromOtherSite(req)) throw new HttpError(403, 'Refused a request from another site.');
    const [, , route, id, version] = url.pathname.split('/');
    // The page asks for the state every second. That is not use of the session.
    const session = sessions.get(req.headers.cookie, route !== 'state');
    if (req.method === 'POST' && route === 'sign-in' && !id) {
      const { key } = await readJson(req) ?? {};
      const newId = await sessions.signIn(key, req.headers.cookie);
      const cookie = sessionCookie(newId);
      return sendJson(res, 200, { state: stateFor(sessions.get(cookie)) }, { 'Set-Cookie': cookie });
    }
    if (req.method === 'POST' && route === 'sign-out' && !id) {
      await readJson(req);
      sessions.signOut(req.headers.cookie);
      return sendJson(res, 200, { state: stateFor(null) }, { 'Set-Cookie': NO_COOKIE });
    }
    if (req.method === 'POST') {
      if (!Object.hasOwn(actions, route) || id) throw new HttpError(404, 'No such route.');
      const result = await actions[route](await readJson(req) ?? {}, session);
      return sendJson(res, 200, { ...result, state: stateFor(session) });
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Use GET or POST.');
    if (route === 'state') return sendJson(res, 200, { ...stateFor(session, Number(url.searchParams.get('revision'))), versions, warnings });
    // For the photo server (server/video-status.mjs).
    if (route === 'status') return sendJson(res, 200, { app: VIDEO_APP_ID });
    if (route === 'places') return sendJson(res, 200, places());
    if (route === 'folder') return sendJson(res, 200, await listFolder(url.searchParams.get('path')));
    if (route === 'immich-videos') {
      const q = url.searchParams;
      // Another filter, or a closed page, ends the reads for this one.
      const left = new AbortController();
      res.on('close', () => left.abort());
      const page = await sessions.videos(signedIn(session), Object.fromEntries(['sort', 'cursor', 'minMB', 'minSeconds', 'minMbps', 'codec', 'takenFrom', 'takenTo'].map(k => [k, q.get(k)])), { signal: left.signal });
      return sendJson(res, 200, { ...page, videos: page.videos.map(v => ({ ...v, inList: queue.hasAsset(v.id, session.userId) })) });
    }
    if (route === 'returned') return sendJson(res, 200, returned.state(signedIn(session)));
    if (route === 'replace-check') return sendJson(res, 200, await replacements.check(signedIn(session)));
    if (route === 'thumbnail' && UUID.test(id ?? '')) {
      const blob = await sessions.use(signedIn(session), client => client.thumbnail(id));
      // Only picture types that cannot hold a script.
      if (!/^image\/(webp|jpeg|png)$/.test(blob.type)) throw new HttpError(502, 'The thumbnail is not a picture.');
      res.writeHead(200, { ...HEADERS, 'Content-Type': blob.type, 'Content-Length': blob.size, 'Cache-Control': 'private, no-store' });
      return void res.end(Buffer.from(await blob.arrayBuffer()));
    }
    if (['video', 'still'].includes(route) && ['original', 'copy'].includes(version)) {
      const job = queue.find(id, session?.userId);
      const file = fileOf(job, version);
      if (route === 'video') {
        const save = url.searchParams.has('save');
        return await sendVideo(req, res, file, save ? { 'Content-Disposition': attachment(version === 'copy' ? uploadName(job.name) : job.name) } : {});
      }
      const image = await still(file, Number(url.searchParams.get('frame')));
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'image/png', 'Content-Length': image.length, 'Cache-Control': job.owner ? 'no-store' : 'private, max-age=600' });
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
      const known = e instanceof HttpError || e instanceof FileError || e instanceof SignInError;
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

// How the queue gets videos from Immich, with the key of their owner.
export const immichDownloads = sessions => ({
  signedIn: owner => !!sessions.of(owner),
  download: ({ job, ...options }) => sessions.useOf(job.owner, client => downloadOriginal(client, { assetId: job.assetId, userId: job.owner, ...options })),
});

async function main() {
  const port = Number(process.argv[2] || process.env.VIDEO_PORT || 8081);
  const tools = await findTools(withLocalTools());
  const scorer = new Scorer();
  const base = process.env.VIDEO_WORK_DIR || fileURLToPath(new URL('./.work', import.meta.url));
  const sessions = new Sessions({ immich: parseImmichUrl(process.env.IMMICH_URL), isBusy: user => queue.isBusy(user) || replacements.isBusy(user), onChange: () => queue.usersChanged() });
  const queue = new Queue({ dir: join(base, 'page'), compress: job => compressVideo({ tools, scorer, ...job }), ...immichDownloads(sessions) });
  const replacements = new Replacements({ queue, sessions });
  const returned = new ReturnedOriginals({ sessions, replacements });
  const server = createVideoServer({ sessions, replacements, returned, queue, still: createStills(tools), versions: tools.versions, warnings: tools.warnings });
  // The port also makes sure that only one server uses the list.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }).catch(e => {
    throw new Error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. The video page may be open already at http://localhost:${port}/` : e.message);
  });
  await queue.load();
  await replacements.recover();
  tools.warnings.forEach(w => console.log(`Warning: ${w}`));
  console.log(`Video page: http://localhost:${port}/`);
  console.log(sessions.immich.ok ? `Immich: ${sessions.immich.display}` : sessions.immich.message);
  console.log('Press Ctrl+C to stop. The list is kept.');
  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all([returned.close(), replacements.close()]);
    await queue.close();
    sessions.close();
    await scorer.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // Started by scripts/start.mjs: stop when that program ends.
  if (process.send) process.once('disconnect', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(e => { console.error(e.message); process.exit(1); });
