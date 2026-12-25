// Signing in to Immich and downloading videos, against the mock Immich server.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READ_ONLY_PERMISSIONS, startMockImmich, uuid } from '../helpers/mock-immich.js';
import { parseImmichUrl } from '../../server/config.mjs';
import { readCodec } from '../../video/codec.mjs';
import { makeBox } from '../../video/boxes.mjs';
import { Sessions } from '../../video/immich.mjs';
import { Queue } from '../../video/queue.mjs';
import { createVideoServer, immichDownloads } from '../../video/server.mjs';

const OWNER = uuid('user', 1);
const FRIEND = uuid('user', 2);
const KEY = 'owner-secret-key-1234567890';
const FRIEND_KEY = 'friend-secret-key-1234567890';
const movie = (text, size = 200_000) => Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42'), Buffer.alloc(size, text)]);
const video = (n, more = {}) => ({ n, name: `v${n}.mp4`, bytes: movie(`video ${n} `, 200_000 + n), mime: 'video/mp4', type: 'VIDEO', duration: 5000, taken: `2024-05-${String(n).padStart(2, '0')}T12:00:00.000Z`, ...more });
const LIBRARY = () => ({
  albums: [], tags: [], stacks: [],
  assets: [
    video(1), video(2), video(3), video(4), video(5),
    video(6, { ownerId: FRIEND }),
    video(7, { visibility: 'hidden' }),
    video(8, { libraryN: 1 }),
    video(9, { name: 'v9.avi' }),
    video(10, { isEdited: true }),
    video(11, { bytes: Buffer.alloc(5000, 'no movie ') }),
    { ...video(12), name: 'photo.jpg', mime: 'image/jpeg', type: 'IMAGE', bytes: readFileSync('tests/fixtures/viewer/scene.jpg') },
  ],
});

const root = mkdtempSync(join(tmpdir(), 'video-immich-'));
const open = [];
after(async () => {
  for (const close of open.reverse()) await close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const cookieIn = res => res.headers.get('set-cookie')?.split(';')[0];
const until = async check => { for (let i = 0; !check(); i++) { if (i > 500) throw new Error('timed out'); await new Promise(r => { setTimeout(r, 10); }); } };

let n = 0;
async function setUp({ immichUrl, now, compress, ...options } = {}) {
  const mock = await startMockImmich({
    library: LIBRARY(),
    keys: { [KEY]: { name: 'Owner', permissions: READ_ONLY_PERMISSIONS }, [FRIEND_KEY]: { name: 'Friend', permissions: READ_ONLY_PERMISSIONS, user: 'friend' }, narrow: { name: 'Narrow', permissions: ['user.read'] } },
    ...options,
  });
  open.push(() => mock.close());
  const dir = join(root, `case-${n++}`);
  let queue;
  const sessions = new Sessions({ immich: parseImmichUrl(immichUrl ?? mock.origin), now, isBusy: user => queue.isBusy(user), onChange: () => queue.usersChanged() });
  queue = new Queue({
    dir,
    compress: compress ?? (async ({ input, output }) => {
      writeFileSync(output, `copy of ${statSync(input).size}`);
      return { status: 'compressed', bytes: statSync(input).size, newBytes: 4, score: 61, frames: 10, codec: 'hevc', samples: [{ frame: 1, score: 61 }] };
    }),
    ...immichDownloads(sessions),
  });
  await queue.load();
  const server = createVideoServer({ queue, sessions, still: async () => Buffer.from('png') });
  await new Promise(r => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  open.push(async () => { server.closeAllConnections(); server.close(); await queue.close(); sessions.close(); });
  // A browser: it keeps its cookie and every text it received.
  const browser = () => {
    const b = { cookie: '', seen: [] };
    b.send = async (path, { body, headers = {} } = {}) => {
      const res = await fetch(`${base}/api/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { cookie: b.cookie, ...(body ? { 'Content-Type': 'application/json', 'X-Video-Tool': '1' } : {}), ...headers },
        body: body && JSON.stringify(body),
      });
      const text = await res.text();
      b.seen.push(text, ...[...res.headers].flat());
      let json = null;
      try { json = JSON.parse(text); } catch { /* a file */ }
      return { status: res.status, headers: res.headers, text, json };
    };
    b.signIn = async key => {
      const res = await b.send('sign-in', { body: { key } });
      if (res.status === 200) b.cookie = cookieIn(res);
      return res;
    };
    b.add = (...ids) => b.send('add-immich', { body: { ids: ids.map(i => uuid('asset', i)) } });
    return b;
  };
  return { mock, dir, sessions, queue, base, browser };
}
const filesIn = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));

test('sign-in: cookie flags, a new ID each time, and refusals', async () => {
  const { browser, sessions, mock } = await setUp();
  const b = browser();
  assert.equal((await b.send('immich-videos')).status, 401);
  const wrong = await b.signIn('wrong');
  assert.equal(wrong.status, 401);
  assert.match(wrong.json.message, /did not accept the API key/);
  assert.equal(wrong.headers.get('set-cookie'), null);
  assert.equal((await b.signIn('')).status, 401);
  assert.equal((await b.signIn('narrow')).status, 401);
  assert.equal(sessions.sessions.size, 0);

  const first = await b.signIn(KEY);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('set-cookie'), /^video_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal(first.json.state.immich.account.name, 'Test Owner');
  const old = b.cookie;
  await b.signIn(KEY);
  assert.notEqual(b.cookie, old);
  assert.equal(sessions.sessions.size, 1, 'the old session of this browser ended');
  const stale = browser();
  stale.cookie = old;
  assert.equal((await stale.send('immich-videos')).status, 401);

  for (const headers of [{ origin: 'http://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await b.send('sign-in', { body: { key: KEY }, headers })).status, 403);
    assert.equal((await b.send('immich-videos', { headers })).status, 403);
  }
  assert.equal((await b.send('sign-in', { body: { key: KEY }, headers: { 'X-Video-Tool': '' } })).status, 415);

  const out = await b.send('sign-out', { body: {} });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(out.json.state.immich.account, null);
  assert.equal((await b.send('immich-videos')).status, 401);
  assert.equal(mock.writes.length, 0);
});

test('ten failed attempts stop sign-in for five minutes', async () => {
  let time = 1e12;
  const { browser } = await setUp({ now: () => time });
  const b = browser();
  for (let i = 0; i < 10; i++) assert.equal((await b.signIn('wrong')).status, 401);
  assert.equal((await b.signIn(KEY)).status, 429);
  time += 5 * 60_000 + 1;
  assert.equal((await b.signIn(KEY)).status, 200);
});

test('a session ends after 30 minutes without use, and polling is not use', async () => {
  let time = 1e12;
  const { browser, queue } = await setUp({ now: () => time });
  const b = browser();
  await b.signIn(KEY);
  time += 29 * 60_000;
  assert.equal((await b.send('immich-videos')).status, 200);
  time += 29 * 60_000;
  assert.ok((await b.send('state?revision=0')).json.immich.account);
  // While the user's video waits, the key is still needed.
  queue.pause(true);
  await b.add(1);
  queue.paused = false;
  queue.current = { job: queue.jobs[0], stop: new AbortController(), began: 0 };
  time += 60 * 60_000;
  assert.ok((await b.send('state?revision=0')).json.immich.account);
  queue.current = null;
  queue.paused = true;
  time += 31 * 60_000;
  assert.equal((await b.send('state?revision=0')).json.immich.account, null);
  assert.equal((await b.send('immich-videos')).status, 401);
});

test('the list of videos: filters, pages, and what cannot be compressed', async () => {
  const { browser, mock } = await setUp();
  const b = browser();
  await b.signIn(KEY);
  const { json } = await b.send('immich-videos?sort=taken-asc');
  const reasons = Object.fromEntries(json.videos.map(v => [v.name, v.reason]));
  assert.deepEqual(reasons, {
    'v1.mp4': null, 'v2.mp4': null, 'v3.mp4': null, 'v4.mp4': null, 'v5.mp4': null,
    'v8.mp4': 'External library', 'v9.avi': 'Only MP4 and MOV files are compressed', 'v10.mp4': 'Has edits in Immich', 'v11.mp4': null,
  });
  assert.equal(json.videos[0].seconds, 5);
  assert.deepEqual((await b.send('immich-videos?takenFrom=2024-05-02&takenTo=2024-05-03&sort=taken-asc')).json.videos.map(v => v.name), ['v2.mp4', 'v3.mp4']);
  assert.equal((await b.send('immich-videos?minMB=1')).json.videos.length, 0);
  assert.equal((await b.send('immich-videos?minSeconds=6')).json.videos.length, 0);
  assert.equal((await b.send('immich-videos?minSeconds=5')).json.videos.length, 9);
  const { size, seconds } = json.videos[0];
  const rate = size * 8 / 1e6 / seconds;
  const names = async more => (await b.send(`immich-videos?minMbps=${more}`)).json.videos.map(v => v.name);
  assert.ok((await names(rate * 0.99)).includes('v1.mp4'));
  assert.ok(!(await names(rate * 1.01)).includes('v1.mp4'));
  const thumbnail = await b.send(`thumbnail/${uuid('asset', 1)}`);
  assert.equal(thumbnail.status, 200);
  assert.match(thumbnail.headers.get('content-type'), /^image\//);
  // The page cannot add what the list would not offer.
  const added = (await b.add(1, 1, 8, 10, 12)).json;
  assert.equal(added.added, 1);
  assert.deepEqual(added.skipped.map(s => s.reason), ['It is already in the list.', 'External library.', 'Has edits in Immich.', 'Not a video.']);
  assert.equal((await b.send('immich-videos?sort=taken-asc')).json.videos[0].inList, true);
  assert.equal((await b.send('add-immich', { body: { ids: ['../../secret'] } })).status, 400);
  // One that was deleted meanwhile does not stop the others.
  const some = (await b.add(2, 999)).json;
  assert.equal(some.added, 1);
  assert.deepEqual(some.skipped, [{ name: '1 video', reason: 'No longer in Immich.' }]);
  assert.equal(mock.writes.length, 0);
});

// A file with a sound track first, and the video data before or after moov.
const track = (kind, codec) => makeBox('trak', makeBox('tkhd', Buffer.alloc(84)), makeBox('mdia', makeBox('mdhd', Buffer.alloc(24)),
  makeBox('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(13)])),
  makeBox('minf', makeBox('stbl', makeBox('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), makeBox(codec, Buffer.alloc(78))), makeBox('stts', Buffer.alloc(40_000))))));
const coded = (codec, { late = true, fill = 0 } = {}) => {
  const [moov, mdat] = [makeBox('moov', makeBox('mvhd', Buffer.alloc(100)), track('soun', 'mp4a'), track('vide', codec)), makeBox('mdat', Buffer.alloc(300_000, fill))];
  return Buffer.concat([makeBox('ftyp', Buffer.from('mp42\0\0\0\0')), ...(late ? [mdat, moov] : [moov, mdat])]);
};

test('the codec is read from a few kilobytes, wherever the index is', async () => {
  const codecOf = async file => {
    let sent = 0;
    const codec = await readCodec(file.length, async (start, end) => { sent += end - start; return file.subarray(start, end); });
    assert.ok(sent <= 5 * 16 * 1024, `${sent} bytes read`);
    return codec;
  };
  for (const [name, codec] of [['avc1', 'h264'], ['hvc1', 'hevc'], ['hev1', 'hevc'], ['av01', 'av1'], ['mp4v', 'other']]) {
    for (const late of [true, false]) assert.equal(await codecOf(coded(name, { late })), codec, `${name} ${late}`);
  }
  const large = coded('avc1');
  const long = Buffer.concat([large.subarray(0, 16), Buffer.from([0, 0, 0, 1]), Buffer.from('mdat'), Buffer.alloc(8), large.subarray(24)]);
  long.writeBigUInt64BE(BigInt(300_016), 24);
  assert.equal(await codecOf(long), 'h264', 'a 64-bit size');
  assert.equal(await codecOf(makeBox('ftyp', Buffer.alloc(8))), null);
  assert.equal(await codecOf(movie('no boxes')), null);
  assert.equal(await codecOf(large.subarray(0, 200_000)), null, 'cut off');
});

test('the library can show one codec, without downloading the videos', async () => {
  const library = () => ({ albums: [], tags: [], stacks: [], assets: ['avc1', 'hvc1', 'av01', 'avc1', 'mp4v'].map((codec, i) => video(i + 1, { bytes: coded(codec, { fill: i }) })) });
  const { browser, mock } = await setUp({ library: library() });
  const b = browser();
  await b.signIn(KEY);
  const names = async codec => (await b.send(`immich-videos?sort=taken-asc&codec=${codec}`)).json.videos.map(v => `${v.name} ${v.codec}`);
  assert.deepEqual(await names('h264'), ['v1.mp4 h264', 'v4.mp4 h264']);
  const asked = () => mock.requests.filter(r => r.route === 'GET /assets/{id}/original').length;
  const before = asked();
  assert.ok(before > 0);
  assert.deepEqual(await names('hevc'), ['v2.mp4 hevc']);
  assert.deepEqual(await names('av1'), ['v3.mp4 av1']);
  assert.deepEqual(await names('other'), ['v5.mp4 other']);
  assert.equal(asked(), before, 'each file is read once');

  const whole = await setUp({ library: library(), ranges: false });
  const c = whole.browser();
  await c.signIn(KEY);
  const refused = await c.send('immich-videos?codec=h264');
  assert.equal(refused.status, 502);
  assert.match(refused.json.message, /Any codec/);
  assert.equal((await c.send('immich-videos')).json.videos.length, 5);
});

test('a video is downloaded, checked, compressed and kept for its user only', async () => {
  const { browser, queue, dir, mock } = await setUp();
  const [mine, friend, nobody] = [browser(), browser(), browser()];
  await mine.signIn(KEY);
  await friend.signIn(FRIEND_KEY);
  queue.pause(true);
  await mine.add(1, 2);
  assert.equal((await friend.add(1)).json?.added ?? 0, 0, 'Immich does not give one user the video of another');
  await friend.add(6);
  for (const [b, others] of [[mine, 1], [friend, 2], [nobody, 3]]) {
    const { json } = await b.send('state?revision=0');
    assert.equal(json.others, others);
    assert.equal(json.jobs.length, 3 - others);
    assert.ok(!JSON.stringify(json.jobs).includes('owner'));
  }
  queue.pause(false);
  await until(() => queue.jobs.every(j => j.status === 'ready'));
  const [job] = queue.jobs;
  assert.deepEqual(readFileSync(queue.originalOf(job)), video(1).bytes);
  assert.ok(queue.copyOf(job).startsWith(join(dir, 'users', OWNER)));

  for (const b of [friend, nobody]) {
    for (const path of [`video/${job.id}/copy`, `video/${job.id}/original`, `still/${job.id}/copy?frame=0`]) assert.equal((await b.send(path)).status, 409, path);
    for (const action of ['approve', 'reject', 'remove', 'again', 'stop']) assert.equal((await b.send(action, { body: { id: job.id } })).status, 409, action);
  }
  assert.equal(job.status, 'ready');
  assert.equal((await mine.send(`video/${job.id}/original`)).status, 200);

  await mine.send('approve', { body: { id: job.id } });
  assert.ok(existsSync(queue.originalOf(job)), 'a replacement needs it');
  const saved = await mine.send(`video/${job.id}/copy?save`);
  assert.equal(saved.text, `copy of ${video(1).bytes.length}`);
  assert.match(saved.headers.get('content-disposition'), /^attachment; filename="v1\.mp4"; filename\*=UTF-8''v1\.mp4$/);
  await mine.send('remove', { body: { id: job.id } });
  await until(() => !existsSync(queue.copyOf(job)));

  // The key is nowhere but in memory.
  await queue.discarding;
  for (const file of filesIn(dir)) assert.ok(!/secret-key/.test(readFileSync(file, 'latin1')), file);
  for (const b of [mine, friend, nobody]) assert.ok(!b.seen.some(t => t.includes('secret-key')));
  assert.equal(mock.writes.length, 0);
  assert.ok(mock.requests.length > 0);
});

test('a damaged download is refused and leaves no file', async () => {
  const { browser, queue, dir } = await setUp({ damage: { 1: 'corrupt', 2: 'short', 3: 'truncate', 4: 'html' } });
  const b = browser();
  await b.signIn(KEY);
  await b.add(1, 2, 3, 4, 11, 5);
  await until(() => queue.jobs.length === 6 && queue.jobs.every(j => ['ready', 'failed'].includes(j.status)));
  const reasons = queue.jobs.map(j => j.reason);
  [/SHA-1/, /bytes, but Immich records/, /dropped|stopped early/, /web page/, /not an MP4 or MOV/].forEach((r, i) => assert.match(reasons[i], r));
  assert.equal(queue.jobs[5].status, 'ready', 'the next video still runs');
  await queue.discarding;
  assert.deepEqual(filesIn(join(dir, 'users')).sort(), [queue.copyOf(queue.jobs[5]), queue.originalOf(queue.jobs[5])].sort());
});

test('after a restart or a sign-out, videos wait until their user signs in', async () => {
  const { browser, queue, dir, sessions } = await setUp();
  const b = browser();
  await b.signIn(KEY);
  queue.pause(true);
  await b.add(1, 2);
  await b.send('sign-out', { body: {} });
  queue.pause(false);
  assert.equal(queue.current, null);
  assert.deepEqual(queue.jobs.map(j => j.status), ['queued', 'queued']);
  await b.signIn(FRIEND_KEY);
  assert.equal(queue.current, null, 'another user does not start them');
  await b.signIn(KEY);
  await until(() => queue.jobs.every(j => j.status === 'ready'));

  // A new start of the server finds the finished work, and no session.
  await queue.saving;
  writeFileSync(join(dir, 'users', OWNER, 'copies', 'left-over.mp4'), 'x');
  const next = new Queue({ dir, compress: async () => { throw new Error('not needed'); }, ...immichDownloads(sessions) });
  await next.load();
  assert.deepEqual(next.state(0, OWNER).jobs.map(j => j.status), ['ready', 'ready']);
  assert.equal(next.state(0, null).jobs.length, 0);
  assert.ok(!existsSync(join(dir, 'users', OWNER, 'copies', 'left-over.mp4')));
  assert.equal(filesIn(join(dir, 'users')).length, 4);
  await next.close();
});

test('the list pauses when Immich does not answer, and a deleted key ends the session', async () => {
  const { browser, queue, mock, sessions } = await setUp();
  const b = browser();
  await b.signIn(KEY);
  queue.pause(true);
  await b.add(1, 2);
  await mock.close();
  queue.pause(false);
  await until(() => queue.paused && !queue.current);
  assert.deepEqual(queue.jobs.map(j => j.status), ['queued', 'queued']);
  assert.match(queue.notice, /could not reach Immich.*press Continue/s);
  assert.equal(sessions.sessions.size, 1);

  const revoked = createServer((req, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"message":"Invalid API key"}'); });
  await new Promise(r => { revoked.listen(Number(new URL(mock.origin).port), '127.0.0.1', r); });
  open.push(() => { revoked.closeAllConnections(); revoked.close(); });
  queue.pause(false);
  await until(() => sessions.sessions.size === 0 && !queue.current);
  assert.deepEqual(queue.jobs.map(j => j.status), ['queued', 'queued']);
});

test('a redirect is not followed, and without IMMICH_URL sign-in is off', async () => {
  const asked = [];
  const other = createServer((req, res) => { asked.push(req.url); res.writeHead(302, { Location: '/elsewhere' }).end(); });
  await new Promise(r => { other.listen(0, '127.0.0.1', r); });
  open.push(() => { other.closeAllConnections(); other.close(); });
  const moved = (await setUp({ immichUrl: `http://127.0.0.1:${other.address().port}` })).browser();
  assert.match((await moved.signIn(KEY)).json.message, /redirect/);
  assert.ok(!asked.includes('/elsewhere'));
  const off = (await setUp({ immichUrl: '' })).browser();
  const { json } = await off.send('state?revision=0');
  assert.equal(json.immich.configured, false);
  assert.match((await off.signIn(KEY)).json.message, /IMMICH_URL is not set/);
});
