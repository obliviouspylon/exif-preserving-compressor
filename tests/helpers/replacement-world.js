// One replacement that can be repeated with a fault at each of its requests,
// for the A12 tests: immich-faults.test.js and immich-tab-closed.test.js.
import assert from 'node:assert/strict';
import { startMockImmich, defaultLibrary, uuid, READ_ONLY_PERMISSIONS } from './mock-immich.js';
import { startPhotoServer } from './photo-server.js';
import { memoryStore } from './memory-store.js';
import { sha } from './prepared-job.js';
import { createImmichClient } from '../../static/js/immich/client.js';
import { COPY_PERMISSIONS, isUncommitted, scopeOf } from '../../static/js/immich/replace-plan.js';
import { itemFor, itemForJob, replaceItems } from '../../static/js/immich/replace-run.js';

export const KEY = 'secret-key-for-every-failure';
const SOURCE = uuid('asset', 1);
const STACK = uuid('stack', 1);
const VIDEO = uuid('asset', 13);
const PERSON = '80000000-0000-4000-8000-000000000001';
// A mock Immich and a photo server of its own, so the faults run side by side.
export async function replacementWorld() {
  const mock = await startMockImmich({ keys: { [KEY]: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', ...COPY_PERMISSIONS, 'asset.delete', 'stack.read', 'stack.update', 'activity.read'] } }, uploads: true });
  const photo = await startPhotoServer(mock.origin);

  const inMock = id => mock.state.assets.find(a => a.dto.id === id);
  const copies = () => mock.state.assets.filter(a => a.dto.originalFileName === 'scene.jpg' && a.dto.id !== SOURCE && a.dto.fileCreatedAt === inMock(SOURCE).dto.fileCreatedAt);

  // One photo with every value the app copies: albums, one of them shared, a cover, a tag, a shared
  // link, the video of a live photo, a stack it is the main photo of, a favorite, a rating, a description, a place and a marked face.
  function freshLibrary() {
    const all = defaultLibrary();
    mock.reset({ library: { ...all, albums: all.albums.map(al => (al.n === 1 ? { ...al, shared: true } : al)), assets: all.assets.filter(a => a.n < 9 || a.n === 13), sharedLinks: [{ n: 1, assets: [1] }], stacks: [{ n: 1, primaryN: 1 }] } });
    for (const id of [SOURCE, uuid('asset', 2)]) inMock(id).stackId = STACK;
    inMock(SOURCE).dto.livePhotoVideoId = VIDEO;
    Object.assign(inMock(SOURCE).faces[0], { sourceType: 'manual', person: { id: PERSON, name: 'x', birthDate: null, isHidden: false, thumbnailPath: '' } });
  }

  function approved(client) {
    const asset = inMock(SOURCE);
    const bytes = Buffer.from(asset.bytes);
    const small = Buffer.concat([bytes.subarray(0, bytes.length - 20), bytes.subarray(bytes.length - 10)]);
    const type = asset.dto.originalMimeType;
    const blob = new Blob([small], { type });
    Object.assign(blob, { sha256: sha('sha256', small), generation: 1, qualityTag: 80 });
    return {
      name: asset.dto.originalFileName, type, size: bytes.length, fileObj: new Blob([bytes], { type }), decision: 'accepted_compressed', compressedBlob: blob, jpegEncoder: 'browser',
      source: { kind: 'immich', assetId: SOURCE, checksum: asset.dto.checksum, sha1: sha('sha1', bytes), sha1Verified: true, scope: scopeOf(client.state()) },
      evidence: { decision: 'accepted_compressed', candidateSha256: blob.sha256, candidateGeneration: 1, scoreStatus: 'ready', scope: 'full', ssimulacra2: 90, algorithm: 'x' },
    };
  }

  // What the new photo lacks, as a list of names.
  function lacking() {
    const [copy] = copies();
    if (!copy) return ['the photo'];
    const from = inMock(SOURCE);
    const album = mock.state.albums.find(a => a.id === uuid('album', 1));
    const x = copy.dto.exifInfo;
    const checks = {
      live: !copy.dto.isTrashed, album: copy.albumIds.includes(album.id), cover: album.albumThumbnailAssetId === copy.dto.id,
      tag: copy.dto.tags.some(t => t.id === uuid('tag', 1)), link: mock.state.sharedLinks[0].assetIds.includes(copy.dto.id),
      favorite: copy.dto.isFavorite, person: copy.faces.length === 1 && copy.faces[0].person?.id === PERSON,
      stack: copy.stackId === STACK && inMock(uuid('asset', 2)).stackId === STACK && mock.state.stacks.find(s => s.id === STACK)?.primaryAssetId === copy.dto.id,
      video: copy.dto.livePhotoVideoId === VIDEO && !!inMock(VIDEO) && !inMock(VIDEO).dto.isTrashed,
      values: ['rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal'].every(k => x[k] === from.dto.exifInfo[k]),
    };
    return Object.keys(checks).filter(k => !checks[k]);
  }

  // A client whose request number `at` (from 0) meets the fault. Connecting is
  // not counted. sent lists the requests with the journal's
  // state at that time.
  async function clientWith(store, { at = -1, fault, close } = {}) {
    let counting = false;
    const sent = [];
    const problems = [];
    const fetchImpl = async (url, init) => {
      if (!counting) return fetch(url, init);
      const n = sent.length;
      const path = new URL(url).pathname.replace('/api/immich', '');
      sent.push({ route: `${init.method} ${path}`, state: [...store.all.values()][0]?.state ?? 'none' });
      if (init.method === 'DELETE') {
        const [job] = await store.jobs(scopeOf(client.state()));
        const states = job.events.map(e => e.state);
        if (states.at(-1) !== 'TRASH_INTENT' || states.at(-2) !== 'VERIFIED') problems.push(`trash request at ${states.slice(-2)}`);
        if (lacking().length) problems.push(`trash request while the new photo lacks ${lacking()}`);
        if (JSON.parse(init.body).force !== false) problems.push('a delete for good');
      }
      const send = () => fetch(url, init);
      return n === at ? fault(send, close) : send();
    };
    const client = createImmichClient({ fetchImpl, apiBase: photo.apiBase });
    assert.equal((await client.connect(KEY, { immichUrl: 'http://immich.test', mode: 'replace' })).ok, true);
    counting = true;
    return { client, sent, problems };
  }

  const options = (client, store) => ({ client, store, wait: async () => {}, lock: (scope, id, fn) => fn() });

  // What the app offers later: the record in the journal when the replacement
  // started, or else the photo again. Returns how many tries it took.
  async function finishLater(store, problems) {
    for (let tries = 1; tries <= 3; tries++) {
      const next = await clientWith(store);
      const [job] = await store.jobs(scopeOf(next.client.state()));
      const item = job && !isUncommitted(job.state) ? itemForJob(job) : itemFor(approved(next.client));
      if (job?.state !== 'COMPLETE') await replaceItems([item], options(next.client, store));
      problems.push(...next.problems);
      const [now] = await store.jobs(scopeOf(next.client.state()));
      if (now?.state === 'COMPLETE') return { tries, job: now };
      if (tries === 3) return { tries, job: now ?? null, message: item.message };
    }
  }

  async function requestsOfOneRun() {
    freshLibrary();
    const store = memoryStore();
    const { client, sent, problems } = await clientWith(store);
    const item = itemFor(approved(client));
    await replaceItems([item], options(client, store));
    assert.equal(item.status, 'done', item.message);
    assert.deepEqual([problems, lacking(), copies().length], [[], [], 1]);
    // The checks repeat the same reads. The first and the last of a kind in one
    // journal state are enough.
    const kind = r => `${r.state} ${r.route}`;
    return sent.map((r, at) => ({ ...r, at })).filter(({ at }) => !(sent.slice(0, at).some(r => kind(r) === kind(sent[at])) && sent.slice(at + 1).some(r => kind(r) === kind(sent[at]))));
  }

  // Runs the replacement with a fault at one request. Returns what is left in
  // the browser and what went wrong so far.
  async function runWithFault(at, fault) {
    freshLibrary();
    const store = memoryStore();
    let close;
    const closed = new Promise(resolve => { close = resolve; });
    const { client, problems } = await clientWith(store, { at, fault, close });
    const item = itemFor(approved(client));
    await Promise.race([replaceItems([item], options(client, store)), closed]);
    if (inMock(SOURCE).dto.isTrashed && lacking().length) problems.push(`the original is in the trash and the new photo lacks ${lacking()}`);
    if (JSON.stringify([...store.all.values()]).includes(KEY) || item.message.includes(KEY)) problems.push('the key was written down');
    return { store, problems };
  }

  // A later run without a fault has to end the replacement.
  async function expectComplete(store, problems) {
    const end = await finishLater(store, problems);
    if (end.job?.state !== 'COMPLETE') problems.push(`ends at ${end.job?.state}: ${end.message}`);
    if (copies().length !== 1) problems.push(`${copies().length} copies in Immich`);
    if (!inMock(SOURCE).dto.isTrashed || lacking().length) problems.push(`not complete: ${lacking()}`);
  }
  // Without the record it may not end, but the photo must still be there.
  async function expectSafe(store, problems) {
    await finishLater(store, problems);
    if (copies().length > 1) problems.push(`${copies().length} copies in Immich`);
    if (inMock(SOURCE).dto.isTrashed && lacking().length) problems.push(`the original is in the trash and the new photo lacks ${lacking()}`);
  }

  const close = async () => {
    await photo.close();
    await mock.close();
  };
  return { requestsOfOneRun, runWithFault, expectComplete, expectSafe, close };
}

// Repeats the replacement for every request, with check(world, left) after
// each. Returns the requests where something went wrong.
export async function atEveryRequest(fault, check) {
  const w = await replacementWorld();
  const wrong = [];
  for (const { at, route, state } of await w.requestsOfOneRun()) {
    const left = await w.runWithFault(at, fault);
    await check(w, left);
    if (left.problems.length) wrong.push(`${at} ${route} (${state}): ${left.problems.join('; ')}`);
  }
  await w.close();
  return wrong;
}
