// The page's queue and server, with a stand-in for the compression.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listFolder } from '../../video/files.mjs';
import { Queue } from '../../video/queue.mjs';
import { createVideoServer, parseRange } from '../../video/server.mjs';

const root = mkdtempSync(join(tmpdir(), 'video-server-'));
const open = [];
after(async () => {
  for (const close of open) await close();
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
// A folder with videos, a queue and a server. `compress` decides the result.
async function setUp(names = ['a.mp4', 'b.mp4'], compress = async ({ input, output }) => {
  writeFileSync(output, 'copy');
  return { status: 'compressed', bytes: statSync(input).size, newBytes: 4, score: 61, frames: 10, codec: 'hevc', samples: [{ frame: 1, score: 61 }] };
}) {
  const dir = join(root, `case-${n++}`);
  mkdirSync(join(dir, 'videos'), { recursive: true });
  const files = names.map(name => join(dir, 'videos', name));
  files.forEach((f, i) => writeFileSync(f, `original ${i} `.repeat(10)));
  const queue = new Queue({ dir: join(dir, 'work'), compress });
  await queue.load();
  const server = createVideoServer({ queue, still: async () => Buffer.from('png') });
  await new Promise(r => { server.listen(0, '127.0.0.1', r); });
  open.push(async () => { server.closeAllConnections(); server.close(); await queue.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, headers = {}) => fetch(`${base}/api/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Video-Tool': '1', ...headers }, body: JSON.stringify(body) });
  return { dir, files, queue, base, port: server.address().port, post };
}
const until = async test => { for (let i = 0; !test(); i++) { if (i > 300) throw new Error('timed out'); await new Promise(r => { setTimeout(r, 10); }); } };
const statuses = queue => queue.jobs.map(j => j.status);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('a copy reaches the user\'s folder only after approval, and originals stay', async () => {
  const { files, queue, post } = await setUp(['a.mp4', 'b.mp4', 'c.mp4']);
  utimesSync(files[0], new Date(1.6e12), new Date(1.6e12));
  const before = files.map(f => readFileSync(f, 'utf8'));
  const added = await (await post('add', { files: [...files, files[0], `${files[0]}.txt`, 'relative.mp4'] })).json();
  assert.equal(added.added, 3);
  assert.deepEqual(added.skipped.map(s => s.reason), ['It is already in the list.', 'It is not a video file.', 'It is not a video file.']);
  await until(() => statuses(queue).every(s => s === 'ready'));
  const folder = join(files[0], '..', 'compressed');
  assert.ok(!existsSync(folder), 'nothing is saved before approval');

  const [a, b, c] = queue.jobs;
  assert.equal((await post('approve', { id: a.id })).status, 200);
  assert.equal(readFileSync(join(folder, 'a.mp4'), 'utf8'), 'copy');
  assert.equal(statSync(join(folder, 'a.mp4')).mtimeMs, 1.6e12);
  assert.equal((await post('approve', { id: a.id })).status, 409, 'only once');

  await post('reject', { id: b.id });
  assert.equal(b.status, 'rejected');
  await until(() => !existsSync(queue.copyOf(b)));

  // An existing file is not replaced, and the copy stays available.
  writeFileSync(join(folder, 'c.mp4'), 'mine');
  const refused = await post('approve', { id: c.id });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).message, /already has a file named c\.mp4/);
  assert.equal(readFileSync(join(folder, 'c.mp4'), 'utf8'), 'mine');
  assert.equal(c.status, 'ready');
  assert.ok(existsSync(queue.copyOf(c)));

  await post('remove', { id: a.id });
  assert.ok(existsSync(join(folder, 'a.mp4')), 'removing from the list keeps the saved copy');
  assert.deepEqual(files.map(f => readFileSync(f, 'utf8')), before);
});

test('a program that still reads the copy does not make a decision fail', { skip: process.platform !== 'win32' && 'only Windows refuses to delete an open file' }, async () => {
  const { dir, files, queue, post } = await setUp();
  await post('add', { files });
  await until(() => statuses(queue).every(s => s === 'ready'));
  const [a, b] = queue.jobs;
  // Opens both copies the way most Windows programs do.
  const script = `$f = '${queue.copyOf(a)}','${queue.copyOf(b)}' | % { [IO.File]::Open($_, 'Open', 'Read', 'Read') }; 'open'; [Console]::In.ReadLine()`;
  const holder = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise(r => { holder.stdout.once('data', r); });
  try {
    assert.equal((await post('approve', { id: a.id })).status, 200);
    assert.equal((await post('reject', { id: b.id })).status, 200);
    assert.deepEqual(statuses(queue), ['approved', 'rejected']);
  } finally {
    holder.stdin.end('\n');
    await new Promise(r => { holder.once('close', r); });
  }
  await queue.close();
  // What could not be deleted goes at the next start.
  const again = new Queue({ dir: join(dir, 'work'), compress: null });
  await again.load();
  assert.deepEqual(readdirSync(join(dir, 'work', 'copies')), []);
});

test('an original that changed or disappeared is not matched with an old copy', async () => {
  const { files, queue, post } = await setUp();
  await post('add', { files });
  await until(() => statuses(queue).every(s => s === 'ready'));
  writeFileSync(files[0], 'edited');
  rmSync(files[1]);
  assert.match((await (await post('approve', { id: queue.jobs[0].id })).json()).message, /changed after it was compressed/);
  assert.match((await (await post('approve', { id: queue.jobs[1].id })).json()).message, /no longer there/);
  assert.ok(!existsSync(join(files[0], '..', 'compressed')));
});

test('pause, stop, and compress again', async () => {
  const gates = [deferred(), deferred(), deferred()];
  let call = 0;
  const { files, queue, post } = await setUp(['a.mp4', 'b.mp4'], async ({ signal }) => {
    const gate = gates[call++];
    await Promise.race([gate.promise, new Promise((_, no) => { signal.addEventListener('abort', () => no(new Error('aborted'))); })]);
    return { status: 'kept', reason: 'Too big.' };
  });
  await post('add', { files });
  assert.deepEqual(statuses(queue), ['running', 'queued'], 'one at a time');
  await post('pause', { paused: true });
  gates[0].resolve();
  await until(() => queue.jobs[0].status === 'kept');
  assert.equal(queue.jobs[1].status, 'queued', 'a paused list starts nothing');
  assert.equal(queue.jobs[0].reason, 'Too big.');
  await post('pause', { paused: false });
  await until(() => queue.jobs[1].status === 'running');
  assert.equal((await post('remove', { id: queue.jobs[1].id })).status, 409);
  await until(() => call === 2);
  await post('stop', { id: queue.jobs[1].id });
  await until(() => queue.jobs[1].status === 'stopped');
  await post('again', { id: queue.jobs[1].id });
  await until(() => queue.jobs[1].status === 'running');
  gates[2].resolve();
  await until(() => queue.jobs[1].status === 'kept');
});

test('a stop in the moment a video starts is not missed', async () => {
  let called = false;
  const { files, queue } = await setUp(['a.mp4'], async () => { called = true; return { status: 'kept' }; });
  queue.pause(true);
  await queue.add(files);
  queue.pause(false);
  assert.equal(queue.jobs[0].status, 'running');
  queue.stop(queue.jobs[0].id);
  await until(() => queue.jobs[0].status !== 'running');
  assert.equal(queue.jobs[0].status, 'stopped');
  assert.equal(called, false);
});

test('a restart keeps the list and waits for the user', async () => {
  const gate = deferred();
  let first = true;
  const { dir, files, queue } = await setUp(['a.mp4', 'b.mp4', 'c.mp4'], async ({ output, signal }) => {
    if (first) { first = false; writeFileSync(output, 'copy'); return { status: 'compressed', bytes: 100, newBytes: 4, samples: [] }; }
    await Promise.race([gate.promise, new Promise((_, no) => { signal.addEventListener('abort', () => no(new Error('aborted'))); })]);
    return { status: 'kept' };
  });
  await queue.add(files);
  await until(() => queue.jobs[1].status === 'running');
  mkdirSync(join(dir, 'work', 'temporary'), { recursive: true });
  await queue.close();
  const again = new Queue({ dir: join(dir, 'work'), compress: async () => ({ status: 'kept' }) });
  await again.load();
  assert.deepEqual(statuses(again), ['ready', 'queued', 'queued']);
  assert.ok(again.paused);
  assert.ok(!existsSync(join(dir, 'work', 'temporary')));
  assert.ok(again.revision > 0);

  // A copy that vanished is reported, and a damaged list is set aside.
  rmSync(again.copyOf(again.jobs[0]));
  const third = new Queue({ dir: join(dir, 'work'), compress: null });
  await third.load();
  assert.equal(third.jobs[0].status, 'failed');
  writeFileSync(join(dir, 'work', 'queue.json'), '{"half');
  const error = console.error;
  console.error = () => {};
  const fourth = new Queue({ dir: join(dir, 'work'), compress: null });
  await fourth.load().finally(() => { console.error = error; });
  assert.deepEqual(fourth.jobs, []);
  assert.ok(readdirSync(join(dir, 'work')).includes('queue.json.damaged'));
});

test('only the page on this computer can use the server', async () => {
  const { files, queue, base, port, post } = await setUp();
  const raw = headers => new Promise((resolve, reject) => { request({ host: '127.0.0.1', port, path: '/api/places', headers }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject).end(); });
  assert.equal(await raw({ Host: `localhost:${port}` }), 200);
  assert.equal(await raw({ Host: `attacker.example:${port}` }), 403, 'a name that points to this computer');
  assert.equal(await raw({ Host: '127.0.0.1' }), 403);
  assert.equal(await raw({ Host: `localhost:${port}`, 'Sec-Fetch-Site': 'cross-site' }), 403);
  assert.equal(await raw({ Host: `localhost:${port}`, Origin: 'https://attacker.example' }), 403);
  assert.equal((await post('add', { files }, { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await post('add', { files }, { 'X-Video-Tool': '' })).status, 415);
  assert.equal((await post('add', { files }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(queue.jobs.length, 0);
  for (const path of ['/shared/index.html', '/shared/js/main.js', '/shared/fonts/../app.css/../../package.json', '/..%2f..%2fpackage.json', '/server.mjs']) assert.notEqual((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(`${base}/shared/app.css`)).status, 200);
  const page = await fetch(`${base}/`);
  assert.match(await page.text(), /Video Compressor/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/api/toString`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Video-Tool': '1' }, body: '{}' })).status, 404);
});

test('videos are sent in parts, and only those in the list', async () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
  assert.deepEqual(parseRange('bytes=4-', 10), { start: 4, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange('bytes=5-99', 10), { start: 5, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), undefined);
  assert.equal(parseRange(undefined, 10), null);
  const { files, queue, base, post } = await setUp(['a.mp4']);
  await post('add', { files });
  await until(() => queue.jobs[0].status === 'ready');
  const { id } = queue.jobs[0];
  const part = await fetch(`${base}/api/video/${id}/original`, { headers: { Range: 'bytes=0-7' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), 'original');
  assert.equal(await (await fetch(`${base}/api/video/${id}/copy`)).text(), 'copy');
  assert.equal((await fetch(`${base}/api/video/${id}/original`, { headers: { Range: 'bytes=999-' } })).status, 416);
  assert.equal((await fetch(`${base}/api/video/other/original`)).status, 409);
  assert.equal((await fetch(`${base}/api/still/${id}/copy?frame=0`)).headers.get('content-type'), 'image/png');
  await post('reject', { id });
  await until(() => !existsSync(queue.copyOf(queue.jobs[0])));
  assert.equal((await fetch(`${base}/api/video/${id}/copy`)).status, 404);
});

test('folders: lists folders and videos, marks copies, and explains problems', async () => {
  const { dir, files } = await setUp(['a.mp4', 'b.MOV', 'notes.txt']);
  const folder = join(files[0], '..');
  mkdirSync(join(folder, 'compressed'));
  copyFileSync(files[0], join(folder, 'compressed', 'a.mp4'));
  const list = await listFolder(`"${folder}"`);
  assert.equal(list.parent, dir);
  assert.deepEqual(list.folders, ['compressed']);
  assert.deepEqual(list.videos.map(v => [v.name, v.hasCopy]), [['a.mp4', true], ['b.MOV', false]]);
  await assert.rejects(listFolder(join(folder, 'none')), /no such folder/);
  await assert.rejects(listFolder('videos'), /full path/);
  await assert.rejects(listFolder(null), /full path/);
});
