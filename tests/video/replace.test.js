// Replacing videos in Immich (video/replace.mjs), against the mock server. A
// stand-in takes the place of the compression.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdtempSync, openAsBlob, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READ_ONLY_PERMISSIONS, startMockImmich, uuid } from '../helpers/mock-immich.js';
import { memoryStore } from '../helpers/memory-store.js';
import { parseImmichUrl } from '../../server/config.mjs';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS } from '../../static/js/immich/permissions.js';
import { findReturned, trashReturned } from '../../static/js/immich/returned.js';
import { directFetch, Sessions } from '../../video/immich.mjs';
import { Queue } from '../../video/queue.mjs';
import { Replacements } from '../../video/replace.mjs';
import { createVideoServer, immichDownloads } from '../../video/server.mjs';

const OWNER = uuid('user', 1);
const FULL = [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete', 'stack.read', 'stack.update', 'activity.read'];
const KEYS = {
  'full-secret': { name: 'Full', permissions: FULL },
  'read-secret': { name: 'Read', permissions: READ_ONLY_PERMISSIONS },
  'friend-secret': { name: 'Friend', permissions: FULL, user: 'friend' },
};
const movie = text => Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42'), Buffer.alloc(50_000, text)]);
const video = (n, more = {}) => ({ n, name: `v${n}.mp4`, bytes: movie(`video ${n} `), mime: 'video/mp4', type: 'VIDEO', duration: 5000, taken: `2024-05-0${n}T12:00:00.000Z`, ...more });
const LIBRARY = () => ({
  albums: [{ n: 1, albumName: 'Trips', description: '' }], tags: [{ n: 1, name: 'Sea', value: 'Sea' }],
  stacks: [{ n: 1, primaryN: 3 }],
  assets: [
    video(1, { albums: [1], tags: [1], faces: ['manual'], isFavorite: true, rating: 4, description: 'Waves', latitude: 1.5, longitude: 2.5 }),
    video(2, { name: 'v2.MOV', mime: 'video/quicktime' }), video(3, { stackN: 1 }), video(4, { stackN: 1 }),
  ],
});

const root = mkdtempSync(join(tmpdir(), 'video-replace-'));
const open = [];
after(async () => {
  for (const close of open.reverse()) await close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const until = async check => { for (let i = 0; !check(); i++) { if (i > 1000) throw new Error('timed out'); await new Promise(r => { setTimeout(r, 5); }); } };

let n = 0;
// The cases in describe() run side by side, each in its own world.
async function setUp(options = {}) {
  const mock = await startMockImmich({ library: LIBRARY(), keys: KEYS, uploads: true, ...options });
  open.push(() => mock.close());
  mock.state.assets[0].faces[0].person = { id: uuid('user', 50), name: 'Ann', birthDate: null, isHidden: false, thumbnailPath: '' };
  const world = { mock, dir: join(root, `case-${n++}`) };
  // Starts the video tool, also a second time on the same folder.
  world.boot = async () => {
    let queue;
    let replacements;
    const sessions = new Sessions({ immich: parseImmichUrl(mock.origin), isBusy: user => queue.isBusy(user) || replacements.isBusy(user), onChange: () => queue.usersChanged() });
    queue = new Queue({
      dir: world.dir,
      compress: async ({ input, output }) => {
        const copy = Buffer.concat([readFileSync(input).subarray(0, 20_000), Buffer.from('small')]);
        writeFileSync(output, copy);
        return { status: 'compressed', bytes: statSync(input).size, newBytes: copy.length, score: 61, quality: 30, samples: [] };
      },
      ...immichDownloads(sessions),
    });
    replacements = new Replacements({ queue, sessions, wait: async (ms, signal) => { signal?.throwIfAborted(); await world.onWait?.(ms); } });
    await queue.load();
    await replacements.recover();
    const server = createVideoServer({ queue, sessions, replacements, still: async () => Buffer.from('png') });
    await new Promise(r => { server.listen(0, '127.0.0.1', r); });
    const close = async () => { server.closeAllConnections(); server.close(); await replacements.close(); await queue.close(); sessions.close(); };
    open.push(close);
    Object.assign(world, { queue, sessions, replacements, close, seen: [], browser: () => {
      let cookie = '';
      const send = async (path, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method: body ? 'POST' : 'GET', headers: { cookie, ...(body ? { 'Content-Type': 'application/json', 'X-Video-Tool': '1' } : {}) }, body: body && JSON.stringify(body) });
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        const text = await res.text();
        world.seen.push(text);
        return { status: res.status, json: JSON.parse(text) };
      };
      return { send, signIn: (key = 'full-secret') => send('sign-in', { key }) };
    } });
  };
  await world.boot();
  // Signs in, and compresses and approves these videos.
  world.approve = async (...ids) => {
    const b = world.browser();
    await b.signIn();
    await b.send('add-immich', { ids: ids.map(i => uuid('asset', i)) });
    await until(() => world.queue.jobs.length === ids.length && world.queue.jobs.every(j => j.status === 'ready'));
    for (const j of world.queue.jobs) assert.equal((await b.send('approve', { id: j.id })).status, 200);
    return b;
  };
  world.idle = () => until(() => !world.replacements.runs.size);
  world.replace = async (b, jobs = world.queue.jobs) => {
    const r = await b.send('replace', { ids: jobs.map(j => j.id) });
    await world.idle();
    return r;
  };
  world.inMock = i => mock.state.assets.find(a => a.dto.id === uuid('asset', i));
  world.added = () => mock.state.assets.filter(a => Number(a.dto.id.slice(-12)) > 900_000);
  world.deletes = () => mock.writes.filter(w => w.route === 'DELETE /assets').length;
  return world;
}
const filesIn = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));

test('approved videos are replaced with everything Immich knows about them, and can come back', async () => {
  const w = await setUp();
  const b = await w.approve(1, 2, 3);
  assert.deepEqual((await b.send('replace-check')).json, { problem: null, days: 30 });
  assert.equal(w.mock.writes.length, 0, 'nothing changes before the user confirms');
  assert.equal((await w.replace(b)).status, 200);
  assert.deepEqual(w.queue.jobs.map(j => [j.status, j.replace.status]), [['replaced', 'done'], ['replaced', 'done'], ['replaced', 'done']]);
  const [one, two, three] = w.added();
  assert.equal(w.added().length, 3);
  assert.equal(two.dto.originalFileName, 'v2.mp4');
  assert.deepEqual(one.albumIds, [uuid('album', 1)]);
  assert.deepEqual(one.dto.tags.map(t => t.name), ['Sea']);
  assert.deepEqual([one.dto.isFavorite, one.dto.exifInfo.rating, one.dto.exifInfo.description, one.dto.exifInfo.latitude], [true, 4, 'Waves', 1.5]);
  assert.equal(one.dto.fileCreatedAt, w.inMock(1).dto.fileCreatedAt);
  assert.equal(one.faces[0].person.id, uuid('user', 50));
  assert.equal(three.stackId, uuid('stack', 1));
  assert.equal(w.mock.state.stacks[0].primaryAssetId, three.dto.id);
  for (const i of [1, 2, 3]) assert.equal(w.inMock(i).dto.isTrashed, true);
  assert.equal(w.inMock(4).dto.isTrashed, false);

  // The working files are gone, the journal stays and holds no key.
  await w.queue.discarding;
  const files = filesIn(w.dir);
  assert.equal(files.filter(f => /originals|copies/.test(f)).length, 0);
  assert.equal(files.filter(f => /journal/.test(f)).length, 3);
  for (const f of files) assert.ok(!/-secret/.test(readFileSync(f, 'latin1')), f);
  assert.ok(!w.seen.some(t => /-secret|sha256/.test(t)));

  const [job] = w.queue.jobs;
  assert.equal((await b.send('restore', { id: job.id })).status, 200);
  assert.equal(w.inMock(1).dto.isTrashed, false);
  assert.equal(job.replace.status, 'restored');
  assert.equal((await b.send('remove', { id: job.id })).status, 200);
  assert.equal(w.added().length, 3, 'the new video stays in Immich');
});

test('without the right sign-in, permission or trash nothing is sent', async () => {
  const w = await setUp({ trashDays: null });
  const b = await w.approve(1);
  const [job] = w.queue.jobs;
  assert.match((await w.replace(b)).json.message, /trash is off/);
  const reader = w.browser();
  const { account } = (await reader.signIn('read-secret')).json.state.immich;
  assert.equal(account.canReplace, false);
  assert.match(account.warnings.join(' '), /can compress videos but not replace them.*asset\.upload/);
  assert.match((await w.replace(reader)).json.message, /also needs: asset\.upload/);
  const friend = w.browser();
  await friend.signIn('friend-secret');
  for (const action of ['restore', 'remove']) assert.equal((await friend.send(action, { id: job.id })).status, 409);
  assert.equal((await friend.send('replace', { ids: [job.id] })).status, 409);
  assert.equal((await w.browser().send('replace', { ids: [job.id] })).status, 401);
  assert.equal(w.mock.writes.length, 0);
  assert.equal(job.replace, undefined);
});

test('a changed copy or a changed original is not replaced', async () => {
  const w = await setUp();
  const b = await w.approve(1, 2, 3, 4);
  const [a, c, d, e] = w.queue.jobs;
  appendFileSync(w.queue.copyOf(a), 'x');
  w.inMock(2).dto.checksum = w.inMock(3).dto.checksum;
  rmSync(w.queue.originalOf(d));
  w.mock.state.activities.push();
  w.inMock(4).dto.isEdited = true;
  await w.replace(b);
  assert.deepEqual(w.queue.jobs.map(j => [j.status, j.replace.status]), Array(4).fill(['approved', 'kept']));
  [/not the file that was compressed/, /changed in Immich/, /no longer in the working folder/, /Has edits/].forEach((r, i) => assert.match(w.queue.jobs[i].replace.message, r));
  assert.equal(w.mock.writes.length, 0);
  assert.equal((await b.send('again', { id: a.id })).status, 200);
  await until(() => a.status === 'ready');
  assert.equal(c.status, 'approved');
  assert.equal(e.status, 'approved');
});

// Every request that changes something, and how it can go wrong.
const ROUTES = ['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'POST /faces', 'PUT /assets/{id}/metadata', 'DELETE /assets'];
describe('faults', { concurrency: 8 }, () => {
for (const [kind, fault] of [['refuses', { status: 400 }], ['fails', { status: 500 }], ['drops', { destroy: true }], ['loses the answer of', { loseAnswer: true }]]) {
  for (const route of ROUTES) {
    test(`Immich ${kind} ${route}: the original is safe and the replacement can be finished`, async () => {
      const w = await setUp();
      const b = await w.approve(1, 2);
      const [job, next] = w.queue.jobs;
      w.mock.setFault(route, fault);
      await w.replace(b);
      assert.ok(w.mock.requests.some(x => x.route === route), 'the fault was hit');
      const trashed = w.inMock(1).dto.isTrashed;
      if (trashed) {
        const [copy] = w.added();
        assert.equal(copy.dto.isFavorite && copy.dto.tags.length === 1 && copy.albumIds.length === 1 && copy.faces.length === 1, true, `${route}: the original left before its copy was complete`);
      }
      if (job.status !== 'replaced') {
        assert.ok(['kept', 'attention'].includes(job.replace.status), `${route}: ${job.replace.status}`);
        assert.ok(job.replace.message, route);
        assert.equal(next.status, 'approved', `${route}: the next video did not start`);
        assert.ok(existsSync(w.queue.originalOf(job)) && existsSync(w.queue.copyOf(job)), `${route}: the working files stay`);
        if (job.replace.started) assert.equal((await b.send('remove', { id: job.id })).status, 409);
      }
      w.mock.clearFaults();
      await w.replace(b);
      assert.deepEqual(w.queue.jobs.map(j => j.status), ['replaced', 'replaced'], `${route}: ${job.replace.message} ${next.replace?.message}`);
      assert.equal(w.added().length, 2, `${route}: nothing was uploaded twice`);
      assert.equal(w.inMock(1).dto.isTrashed, true);
      await w.close();
    });
  }
}
});

test('a file that arrives damaged keeps the original, for good', async () => {
  const w = await setUp({ damage: { 900001: 'corrupt' } });
  const b = await w.approve(1);
  await w.replace(b);
  const [job] = w.queue.jobs;
  assert.equal(job.status, 'approved');
  assert.equal(job.replace.final, true);
  assert.match(job.replace.message, /differs from the one that was sent/);
  assert.equal(w.inMock(1).dto.isTrashed, false);
  await w.replace(b);
  assert.equal(w.deletes(), 0);
  assert.equal((await b.send('remove', { id: job.id })).status, 200);
});

test('no preview of the new video keeps the original in place', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  w.mock.setFault('GET /assets/{id}/thumbnail', { status: 404 });
  await w.replace(b);
  assert.match(w.queue.jobs[0].replace.message, /no preview of the new video/);
  assert.equal(w.deletes(), 0);
  w.mock.clearFaults();
  await w.replace(b);
  assert.equal(w.queue.jobs[0].status, 'replaced');
});

describe('restarts', { concurrency: 8 }, () => {
  for (const route of ['GET /albums', ...ROUTES, 'GET /assets/{id}/original']) {
    test(`a tool that stops at ${route} goes on after a restart, and uploads once`, async () => {
    const w = await setUp();
    let b = await w.approve(1);
    let hit = false;
    // Holds this request until the tool is gone.
    w.mock.setFault(route, { delayMs: 1500 });
    const count = w.mock.requests.length;
    await b.send('replace', { ids: [w.queue.jobs[0].id] });
    await until(() => { hit = w.mock.requests.slice(count).some(r => r.route === route); return hit; });
    // The list on the disk still says that it was under way.
    const list = readFileSync(join(w.dir, 'queue.json'), 'utf8');
    await w.close();
    w.mock.clearFaults();
    writeFileSync(join(w.dir, 'queue.json'), list);
    await w.boot();
    const [job] = w.queue.jobs;
    // The trash request is not cut off, so it can still have finished.
    assert.ok(['kept', 'attention', ...(route === 'DELETE /assets' ? ['done'] : [])].includes(job.replace.status), job.replace.status);
    assert.equal(w.replacements.runs.size, 0, 'nothing goes on without the user');
    b = w.browser();
    await b.signIn();
    await w.replace(b);
    // A request that was still held may have arrived in between.
    if (job.status !== 'replaced') await w.replace(b);
    assert.equal(job.status, 'replaced', `${route}: ${job.replace.message}`);
    assert.equal(w.added().length, 1, route);
    await w.close();
    });
  }
});

test('stopping and signing out leave a clear state', async () => {
  const w = await setUp();
  const b = await w.approve(1, 2);
  w.mock.setFault('PUT /assets/copy', { delayMs: 100 });
  await b.send('replace', { ids: w.queue.jobs.map(j => j.id) });
  await until(() => w.mock.requests.some(r => r.route === 'PUT /assets/copy'));
  assert.equal((await b.send('state?revision=0')).json.immich.replacing, true);
  await b.send('stop-replacing', {});
  await w.idle();
  assert.deepEqual(w.queue.jobs.map(j => j.replace.status), ['attention', 'kept']);
  assert.equal(w.deletes(), 0);

  const count = w.mock.requests.length;
  await b.send('replace', { ids: w.queue.jobs.map(j => j.id) });
  await until(() => w.mock.requests.length > count + 6);
  await b.send('sign-out', {});
  await w.idle();
  w.mock.clearFaults();
  assert.equal((await b.send('state?revision=0')).json.jobs.length, 0);
  await b.signIn();
  await w.replace(b);
  assert.deepEqual(w.queue.jobs.map(j => j.status), ['replaced', 'replaced']);
  assert.equal(w.added().length, 2);
});

test('a damaged journal file stops replacing', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  w.mock.setFault('PUT /assets/copy', { status: 500 });
  await w.replace(b);
  await w.close();
  const [file] = filesIn(join(w.dir, 'users', OWNER, 'journal'));
  writeFileSync(file, '{"id":');
  await w.boot();
  const again = w.browser();
  await again.signIn();
  w.mock.clearFaults();
  const writes = w.mock.writes.length;
  await w.replace(again);
  assert.match(w.queue.jobs[0].replace.message, /cannot be read, so no video is replaced/);
  assert.equal(w.mock.writes.length, writes);
});

test('a large upload is not held in memory', async () => {
  const path = join(root, 'large.mp4');
  const size = 600 * 1024 ** 2;
  const fd = openSync(path, 'w');
  ftruncateSync(fd, size);
  closeSync(fd);
  let got = 0;
  const server = createServer(async (req, res) => { for await (const chunk of req) got += chunk.length; res.end('{}'); });
  await new Promise(r => { server.listen(0, '127.0.0.1', r); });
  open.push(() => { server.closeAllConnections(); server.close(); });
  const before = process.memoryUsage().rss;
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss - before); }, 20);
  const body = new FormData();
  body.append('assetData', await openAsBlob(path), 'large.mp4');
  await directFetch()(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body });
  clearInterval(timer);
  assert.ok(got > size);
  assert.ok(peak < size / 2, `${Math.round(peak / 1e6)} MB more memory`);
});

test('an original video that a phone uploaded again is found without the journal', async () => {
  const w = await setUp();
  const b = await w.approve(2);
  await w.replace(b);
  const { state } = w.mock;
  state.assets.splice(state.assets.indexOf(w.inMock(2)), 1);
  state.assets.push(state.makeAsset({ ...video(9), name: 'v2.MOV', mime: 'video/quicktime', bytes: movie('video 2 '), taken: '2024-05-02T12:00:00.000Z' }));
  const client = createImmichClient({ fetchImpl: directFetch(), apiBase: parseImmichUrl(w.mock.origin).apiBase });
  await client.connect('full-secret', { immichUrl: 'x', mode: 'replace' });
  const options = { client, store: memoryStore(), wait: async () => {}, lock: (s, i, fn) => fn(), type: 'VIDEO' };
  assert.deepEqual((await findReturned({ ...options, type: 'IMAGE' })).pairs, [], 'the photo app looks at photos only');
  const { pairs } = await findReturned(options);
  assert.deepEqual(pairs.map(p => [p.returnedId, p.keptId, p.reasons]), [[uuid('asset', 9), w.added()[0].dto.id, []]]);
  assert.equal((await trashReturned(pairs, options))[0].ok, true);
  assert.equal(w.inMock(9).dto.isTrashed, true);
});

test('the video page finds returned originals and moves only the ones that lose nothing', async () => {
  const w = await setUp();
  const b = await w.approve(1, 2);
  await w.replace(b);
  const { state } = w.mock;
  // Immich empties its trash, and the phone uploads both again.
  for (const i of [1, 2]) state.assets.splice(state.assets.indexOf(w.inMock(i)), 1);
  state.assets.push(state.makeAsset({ ...video(8), name: 'v1.mp4', bytes: movie('video 1 '), description: 'Another text' }));
  state.assets.push(state.makeAsset({ ...video(9), name: 'v2.MOV', mime: 'video/quicktime', bytes: movie('video 2 '), taken: '2024-05-02T12:00:00.000Z' }));
  const done = async () => {
    let answer;
    do { await new Promise(r => { setTimeout(r, 5); }); answer = (await b.send('returned')).json; } while (answer.busy);
    return answer;
  };
  const deletes = w.deletes();
  assert.equal((await b.send('find-returned', {})).status, 200);
  assert.equal((await b.send('find-returned', {})).status, 409, 'one at a time');
  const found = await done();
  assert.match(found.message, /^2 returned originals found in \d videos\. 1 left out/);
  const [kept, free] = [8, 9].map(i => found.pairs.find(p => p.id === uuid('asset', i)));
  assert.deepEqual(kept.reasons, ['It has another description.']);
  assert.deepEqual(free.reasons, []);
  assert.equal(w.deletes(), deletes, 'a search moves nothing');

  // Another user sees nothing of it, and cannot move it.
  const friend = w.browser();
  assert.equal((await friend.send('returned')).status, 401);
  await friend.signIn('friend-secret');
  assert.deepEqual((await friend.send('returned')).json.pairs, []);
  assert.equal((await friend.send('move-returned', { ids: [free.id] })).status, 409);
  assert.equal((await b.send('move-returned', { ids: [kept.id, w.added()[0].dto.id] })).status, 409, 'only what was found and loses nothing');

  assert.equal((await b.send('move-returned', { ids: [kept.id, free.id] })).status, 200);
  const moved = await done();
  assert.match(moved.message, /^1 returned original moved to the Immich trash/);
  assert.deepEqual(moved.pairs.map(p => p.id), [kept.id]);
  assert.equal(w.inMock(9).dto.isTrashed, true);
  assert.equal(w.inMock(8).dto.isTrashed, false);
  assert.ok(w.added().every(a => !a.dto.isTrashed));

  await b.send('sign-out', {});
  await b.signIn();
  assert.deepEqual((await b.send('returned')).json.pairs, [], 'the result goes with the sign-in');
});

// The cases below were found by a review of the first version.
const gone = (w, i) => w.mock.state.assets.splice(w.mock.state.assets.indexOf(w.inMock(i)), 1);

test('an original that changes while Immich makes the preview stays', async () => {
  const w = await setUp();
  const b = await w.approve(2);
  w.mock.setFault('GET /assets/{id}/thumbnail', { status: 404 });
  w.onWait = () => {
    if (!w.mock.requests.some(r => r.route === 'GET /assets/{id}/thumbnail')) return;
    w.inMock(2).dto.exifInfo.description = 'Added meanwhile';
    w.mock.clearFaults();
  };
  await w.replace(b);
  const [job] = w.queue.jobs;
  assert.equal(w.inMock(2).dto.exifInfo.description, 'Added meanwhile', 'the preview was waited for');
  assert.equal(job.replace.status, 'attention');
  assert.match(job.replace.message, /differ now/);
  assert.equal(w.deletes(), 0);
  await w.replace(b);
  assert.equal(job.status, 'replaced');
  assert.equal(w.added()[0].dto.exifInfo.description, 'Added meanwhile');
});

test('when Immich lost the original, the last copy can be saved and is not removed by accident', async () => {
  for (const when of ['before the trash', 'after the trash request']) {
    const w = await setUp();
    const b = await w.approve(1);
    const [job] = w.queue.jobs;
    w.mock.setFault(when === 'before the trash' ? 'PUT /tags/assets' : 'DELETE /assets', { status: 500 });
    await w.replace(b);
    w.mock.clearFaults();
    gone(w, 1);
    await w.replace(b);
    assert.equal(job.replace.originalGone, true, `${when}: ${job.replace.message}`);
    assert.match(job.replace.message, /The working folder still has a copy/);
    assert.equal((await b.send('remove', { id: job.id })).status, 409);
    await w.close();
    await w.boot();
    const again = w.browser();
    await again.signIn();
    assert.ok(existsSync(w.queue.originalOf(w.queue.jobs[0])), 'also after a restart');
    assert.equal((await again.send('remove', { id: job.id, lastCopy: true })).status, 200);
  }
});

test('a lost list does not cost the files of an unfinished replacement', async () => {
  const w = await setUp();
  let b = await w.approve(1, 2);
  w.mock.setFault('PUT /assets/copy', { status: 500 });
  await w.replace(b);
  await w.close();
  writeFileSync(join(w.dir, 'queue.json'), '');
  for (let i = 0; i < 2; i++) { await w.boot(); await w.close(); }
  await w.boot();
  assert.deepEqual(w.queue.jobs.map(j => [j.assetId, j.status, j.replace.status, j.replace.started]), [[uuid('asset', 1), 'approved', 'attention', true]]);
  w.mock.clearFaults();
  b = w.browser();
  await b.signIn();
  await w.replace(b);
  assert.equal(w.queue.jobs[0].status, 'replaced', w.queue.jobs[0].replace.message);
  assert.equal(w.added().length, 1);
});

test('a journal that cannot be read does not make a started replacement look untouched', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  w.mock.setFault('PUT /assets/copy', { status: 500 });
  await w.replace(b);
  await w.close();
  writeFileSync(filesIn(join(w.dir, 'users', OWNER, 'journal'))[0], '{');
  await w.boot();
  const c = w.browser();
  await c.signIn();
  await w.replace(c);
  const [job] = w.queue.jobs;
  assert.deepEqual([job.replace.status, job.replace.started], ['attention', true]);
  for (const action of ['remove', 'again', 'give-up']) assert.notEqual((await c.send(action, { id: job.id })).status, 200, action);
  assert.ok(existsSync(w.queue.originalOf(job)));
});

test('.m4v and .mov are uploaded as .mp4', async () => {
  const w = await setUp();
  w.mock.state.assets.push(w.mock.state.makeAsset(video(5, { name: 'v5.m4v', mime: 'video/x-m4v' })));
  const b = await w.approve(5, 2);
  await w.replace(b);
  assert.deepEqual(w.queue.jobs.map(j => j.status), ['replaced', 'replaced'], w.queue.jobs[0].replace.message);
  assert.deepEqual(w.added().map(a => a.dto.originalFileName), ['v5.mp4', 'v2.mp4']);
});

test('a replacement that can never match can be ended', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  const [job] = w.queue.jobs;
  w.mock.setFault('PUT /assets/copy', { status: 500 });
  await w.replace(b);
  w.mock.clearFaults();
  w.added()[0].dto.exifInfo.model = 'Another camera';
  for (let i = 0; i < 2; i++) await w.replace(b);
  assert.match(job.replace.message, /other camera values/);
  assert.equal(job.replace.canGiveUp, true);
  assert.equal((await b.send('give-up', { id: job.id })).status, 200);
  assert.equal(job.replace.final, true);
  assert.match(job.replace.message, /You ended this replacement/);
  assert.deepEqual([w.deletes(), w.inMock(1).dto.isTrashed, w.added().length], [0, false, 1]);
  assert.equal((await b.send('remove', { id: job.id })).status, 200);
});

test('a video whose original was restored in Immich can be replaced again', async () => {
  const w = await setUp();
  let b = await w.approve(1);
  await w.replace(b);
  assert.equal((await b.send('remove', { id: w.queue.jobs[0].id })).status, 200);
  w.inMock(1).dto.isTrashed = false;
  w.added()[0].dto.isTrashed = true;
  w.mock.state.assets.splice(w.mock.state.assets.indexOf(w.added()[0]), 1);
  b = await w.approve(1, 2);
  await w.replace(b);
  assert.deepEqual(w.queue.jobs.map(j => j.status), ['replaced', 'replaced'], w.queue.jobs[0].replace?.message);
});

test('another IMMICH_URL is named as the reason', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  w.mock.setFault('PUT /assets/copy', { status: 500 });
  await w.replace(b);
  await w.close();
  const [file] = filesIn(join(w.dir, 'users', OWNER, 'journal'));
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...record, server: 'http://old-name:2283' }));
  await w.boot();
  w.mock.clearFaults();
  const c = w.browser();
  await c.signIn();
  await w.replace(c);
  const [job] = w.queue.jobs;
  assert.match(job.replace.message, /IMMICH_URL set to http:\/\/old-name:2283/);
  assert.deepEqual([job.replace.status, job.replace.started, w.deletes()], ['attention', true, 0]);
});

test('a run uses the sign-in that started it', async () => {
  const w = await setUp();
  await w.browser().signIn();
  const [older] = w.sessions.sessions.values();
  const b = await w.approve(1);
  // Any use of it would fail.
  older.client = { disconnect() {} };
  await w.replace(b);
  assert.equal(w.queue.jobs[0].status, 'replaced', w.queue.jobs[0].replace.message);
  assert.equal(w.sessions.sessions.size, 2);
});

test('a copy that arrives late is not doubled after compressing again', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  const [job] = w.queue.jobs;
  w.mock.setFault('POST /assets', { loseAnswer: true });
  const [session] = w.sessions.sessions.values();
  const { client } = session;
  session.client = { ...client, state: client.state, findByChecksum: async () => null };
  await w.replace(b);
  const first = w.added()[0];
  w.mock.clearFaults();
  session.client = client;
  assert.equal(job.replace.status, 'kept', job.replace.message);
  // The new encode has other bytes.
  const compress = w.queue.compress;
  w.queue.compress = async o => { const r = await compress(o); appendFileSync(o.output, 'again'); return r; };
  assert.equal((await b.send('again', { id: job.id })).status, 200);
  await until(() => job.status === 'ready');
  await b.send('approve', { id: job.id });
  await w.replace(b);
  assert.match(job.replace.message, /arrived in Immich after all/);
  assert.equal(w.added().length, 1);
  first.dto.isTrashed = true;
  await w.replace(b);
  assert.equal(job.status, 'replaced', job.replace.message);
});

test('an original restored in Immich halfway is said to be restored', async () => {
  const w = await setUp();
  const b = await w.approve(1);
  const [job] = w.queue.jobs;
  // The check after the trash request cannot reach Immich.
  const [session] = w.sessions.sessions.values();
  const { client } = session;
  session.client = { ...client, state: client.state, trashAsset: async id => { await client.trashAsset(id); w.mock.setFault('GET /faces', { status: 500 }); } };
  await w.replace(b);
  assert.equal(w.inMock(1).dto.isTrashed, true);
  assert.equal(job.replace.status, 'attention');
  assert.equal(job.replace.canGiveUp, false, 'the original is in the trash');
  w.mock.clearFaults();
  w.inMock(1).dto.isTrashed = false;
  await w.replace(b);
  assert.deepEqual([job.replace.status, job.replace.final], ['restored', true], job.replace.message);
  assert.match(job.replace.message, /Both videos are in Immich/);
});
