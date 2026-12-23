// A08: the journal of a replacement, its export and import, the tab locks and
// the conditions that must hold before a replacement starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NEXT, advance, exportJournal, isUnfinished, journalEvent, readJournal, recordStep, shouldImport,
} from '../../static/js/immich/journal.js';
import { COPY_PERMISSIONS, fingerprintOf, isUncommitted, readiness, REPLACE_PERMISSIONS } from '../../static/js/immich/replace-plan.js';
import { BusyError, hasRoomFor, requestPersistence, withAssetLock, withBatchLock } from '../../static/js/immich/browser-guards.js';
import { uuid } from '../helpers/mock-immich.js';
import { memoryStore } from '../helpers/memory-store.js';

const scope = { server: 'http://immich.test', accountId: uuid('user', 1) };
const at = '2026-12-22T10:00:00.000Z';
const relation = ids => ({ status: ids.length ? 'present' : 'absent', ids });
const snapshot = { fileName: 'a.jpg', latitude: 38.7, albums: relation([uuid('album', 1)]), tags: relation([]), people: relation([]), sharedLinks: { status: 'unknown', ids: [] } };
const fingerprint = await fingerprintOf(snapshot);

function job(n = 1, over = {}) {
  return {
    id: `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...scope, state: 'CANDIDATE_STAGED', createdAt: at, updatedAt: at,
    source: { assetId: uuid('asset', n), name: 'a.jpg', mime: 'image/jpeg', bytes: 100, sha1: 'a'.repeat(40), checksum: 'x' },
    candidate: { name: 'a.jpg', mime: 'image/jpeg', bytes: 50, sha1: 'b'.repeat(40), sha256: 'c'.repeat(64), kind: 'compressed', quality: 80, encoder: 'browser', score: 90, algorithm: 's', scope: 'full', metadataFields: [] },
    snapshot, fingerprint, immichVersion: '4.0.0', backupOfferedAt: null,
    events: [journalEvent('SOURCE_VERIFIED', at), journalEvent('CANDIDATE_STAGED', at)],
    ...over,
  };
}
const through = (j, ...states) => states.reduce((x, s) => advance(x, s, {}, at), j);

test('the original reaches the trash only right after a complete verification', () => {
  const all = Object.keys(NEXT);
  for (const [from, to] of Object.entries(NEXT)) for (const s of to) assert.ok(all.includes(s), `${from} to ${s}`);
  const before = target => all.filter(s => NEXT[s].includes(target));
  assert.deepEqual(before('TRASH_INTENT'), ['VERIFIED']);
  assert.deepEqual(before('VERIFIED'), ['VERIFYING']);
  assert.deepEqual(before('UPLOAD_INTENT'), ['PREFLIGHT_PASSED']);
  assert.throws(() => advance(job(), 'TRASH_INTENT'), /cannot go from CANDIDATE_STAGED to TRASH_INTENT/);
  assert.equal(through(job(), 'APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT').events.length, 5);
});

test('an event keeps only known details, so a key cannot enter the journal', () => {
  const j = advance(through(job(), 'APPROVED', 'PREFLIGHT_PASSED'), 'UPLOAD_INTENT', { httpStatus: 201, assetId: uuid('asset', 9), message: 'm', headers: { 'x-api-key': 'secret' }, key: 'secret' }, at);
  assert.deepEqual(j.events.at(-1), { at, state: 'UPLOAD_INTENT', httpStatus: 201, assetId: uuid('asset', 9), message: 'm' });
  const text = exportJournal([{ ...j, apiKey: 'secret', source: { ...j.source, note: 'secret' } }], at);
  assert.ok(!text.includes('secret'));
});

test('a step is checked against the stored record, and a refused step changes nothing', async () => {
  const store = memoryStore();
  await store.stage(job(), {});
  await recordStep(job().id, scope, 'APPROVED', {}, { store });
  await assert.rejects(recordStep(job().id, scope, 'UPLOADED', {}, { store }), /cannot go/);
  await assert.rejects(recordStep(job().id, { ...scope, accountId: 'x' }, 'BLOCKED', {}, { store }), /no longer in the journal/);
  assert.equal((await store.jobs(scope))[0].state, 'APPROVED');
});

test('started replacements are unfinished until their end, and cannot be removed', async () => {
  const started = through(job(), 'APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT');
  assert.equal(isUnfinished(job()), false);
  assert.equal(isUnfinished(started), true);
  assert.equal(isUnfinished({ ...started, state: 'COMPLETE' }), false);
  assert.equal(isUncommitted('COMPLETE'), false);
  const store = memoryStore();
  await store.stage(started, {});
  assert.equal(await store.remove([started.id], scope), 0);
});

test('export and import give the same records, for this account only', async () => {
  const other = job(2, { accountId: uuid('user', 2) });
  const { jobs, otherAccounts } = await readJournal(exportJournal([job(), other], at), scope);
  assert.deepEqual(jobs, [job()]);
  assert.equal(otherAccounts, 1);
});

test('a damaged journal is refused as a whole', async () => {
  const good = JSON.parse(exportJournal([job(), job(2)], at));
  const cases = [
    ['not json', '{', /not JSON/],
    ['another file', '{"jobs":[]}', /not a journal/],
    ['newer version', { ...good, version: 2 }, /version 2/],
    ['changed location', { ...good, jobs: [good.jobs[0], { ...good.jobs[1], snapshot: { ...snapshot, latitude: 1 } }] }, /Record 2/],
    ['unknown state', { ...good, jobs: [{ ...good.jobs[0], state: 'DONE' }] }, /Record 1/],
    ['state without its event', { ...good, jobs: [{ ...good.jobs[0], state: 'VERIFIED' }] }, /Record 1/],
    ['asset ID is a path', { ...good, jobs: [{ ...good.jobs[0], source: { ...good.jobs[0].source, assetId: '../users' } }] }, /Record 1/],
    ['prototype name', { ...good, jobs: [{ ...good.jobs[0], state: 'constructor' }] }, /Record 1/],
    ['null record', { ...good, jobs: [null] }, /Record 1/],
  ];
  for (const [name, data, expected] of cases) {
    await assert.rejects(readJournal(typeof data === 'string' ? data : JSON.stringify(data), scope), expected, name);
  }
});

test('an import never replaces a started record with one that did not start', () => {
  const plain = job();
  const started = through(plain, 'APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT');
  const later = advance(started, 'UPLOADED', {}, at);
  const otherId = { ...plain, id: job(5).id };
  assert.equal(shouldImport(plain, []), true);
  assert.equal(shouldImport(plain, [plain]), false);
  assert.equal(shouldImport(later, [started]), true);
  assert.equal(shouldImport(started, [later]), false);
  assert.equal(shouldImport(plain, [started]), false);
  assert.equal(shouldImport(otherId, [started]), false);
  assert.equal(shouldImport(otherId, [plain]), false);
  assert.equal(shouldImport(started, [otherId]), true);
});

test('locks: a second holder is told to wait, different photos do not block each other', async () => {
  const held = new Set();
  const locks = {
    async request(name, options, fn) {
      if (held.has(name)) return fn(null);
      held.add(name);
      try { return await fn({ name }); } finally { held.delete(name); }
    },
  };
  await withBatchLock(async () => {
    await assert.rejects(withBatchLock(() => 1, { locks }), BusyError);
    await withAssetLock(scope, 'a', async () => {
      await assert.rejects(withAssetLock(scope, 'a', () => 1, { locks }), BusyError);
      assert.equal(await withAssetLock(scope, 'b', () => 2, { locks }), 2);
    }, { locks });
  }, { locks });
  assert.equal(await withBatchLock(() => 3, { locks }), 3);
  await assert.rejects(withBatchLock(() => 1, { locks: null }), /no Web Locks/);
});

test('storage: persistence and room', async () => {
  assert.equal(await requestPersistence({ storage: { persisted: async () => false, persist: async () => true } }), true);
  assert.equal(await requestPersistence({ storage: { persisted: async () => false, persist: async () => { throw new Error('x'); } } }), false);
  assert.equal(await requestPersistence({ storage: null }), false);
  const storage = { estimate: async () => ({ quota: 1000, usage: 500 }) };
  assert.equal(await hasRoomFor(400, { storage }), true);
  assert.equal(await hasRoomFor(480, { storage }), false);
  assert.equal(await hasRoomFor(480, { storage: {} }), true);
});

test('readiness: a read-only key, no trash and unfinished work each block, an untested version warns', () => {
  const good = {
    info: { mode: 'replace', permissions: Object.keys(REPLACE_PERMISSIONS), version: '4.0.0', versionStatus: 'tested' },
    trash: { enabled: true, days: 30, maintenance: false }, persistent: true, jobs: [{ backupOfferedAt: at }], unfinished: 0,
  };
  const levels = over => readiness({ ...good, ...over }).filter(r => r.level !== 'ok').map(r => `${r.level}: ${r.text}`);
  assert.deepEqual(levels({}), []);
  assert.match(levels({ info: { ...good.info, permissions: ['asset.read'] } })[0], /^blocked: .*asset\.upload/);
  assert.match(levels({ info: { ...good.info, permissions: ['asset.upload', 'face.read'] } })[0], /^warning: .*before copying .*asset\.copy/);
  assert.match(readiness({ ...good, info: { ...good.info, permissions: [...COPY_PERMISSIONS, 'asset.upload'] } })[0].text, /will also need asset\.delete/);
  assert.match(levels({ info: { ...good.info, mode: 'read' } })[0], /^blocked: You are connected read only/);
  assert.match(levels({ info: { ...good.info, versionStatus: 'unverified' } })[0], /^warning/);
  assert.match(levels({ trash: null })[0], /^blocked/);
  assert.match(levels({ trash: { ...good.trash, enabled: false } })[0], /^blocked: .*delete it for good/);
  assert.match(levels({ trash: { ...good.trash, days: 0 } })[0], /^blocked/);
  assert.match(levels({ trash: { ...good.trash, maintenance: true } })[0], /^blocked/);
  assert.match(levels({ unfinished: 1 })[0], /^blocked: 1 earlier upload is/);
  assert.match(levels({ persistent: false })[0], /^warning/);
  assert.match(levels({ jobs: [{ backupOfferedAt: null }] })[0], /^warning: 1 of 1/);
});
