// Replaces videos in Immich (spec, Phase 5 section 5.6). The steps, their
// checks and the journal are those of the photo app (static/js/immich):
// upload the copy as a new asset, copy what Immich knows about the original,
// compare both, and only then move the original to the trash. Nothing here
// deletes for good.
//
// One video of a user is replaced at a time. When a step fails, the videos
// after it do not start.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, openAsBlob } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isTrashStep, journalEvent, newAssetId, NEXT, recordStep } from '../static/js/immich/journal.js';
import { missingPermissions } from '../static/js/immich/permissions.js';
import { fingerprintOf, isUncommitted, sameScope, scopeOf, snapshotOf } from '../static/js/immich/replace-plan.js';
import { itemForJob, replaceItems } from '../static/js/immich/replace-run.js';
import { UUID } from '../static/js/immich/routes.js';
import { sharedAlbumProblem } from '../static/js/immich/shared-albums.js';
import { findStack } from '../static/js/immich/stack.js';
import { isGone, ORIGINAL_GONE } from '../static/js/immich/steps.js';
import { canRestore, restoreOriginal, trashProblem } from '../static/js/immich/trash.js';
import { sentBefore } from '../static/js/immich/upload.js';
import { sleep } from '../static/js/immich/wait.js';
import { compareStored } from './download.mjs';
import { FileError, uploadName } from './files.mjs';
import { REPLACE_NEEDS, videoReason } from './immich.mjs';
import { JournalStore } from './journal-store.mjs';

// Nothing more happens to a video in these states.
const FINAL = ['FAILED_SAFE', 'RESTORED', 'COMPLETE'];

// The shared steps speak of photos and of the browser.
const inWords = text => (text ?? '')
  .replace("no longer in the browser's storage. Prepare it again", 'no longer in the working folder. Compress it again')
  .replace('Prepare it again', 'Compress it again')
  .replace('after you prepared it', 'after the replacement started')
  .replace('This browser still has a copy', 'The working folder still has a copy')
  .replace('Check it again before the next try', 'Press "Finish replacing" to try again')
  .replace(/Check it again( or|\b)/, 'Press "Finish replacing"$1')
  .replaceAll('Another tab of this app', 'The video tool')
  .replace(/(?<!live )\bphoto(s?)\b/g, 'video$1');

// What the page has to know about a record. started: Immich may have changed.
const factsOf = record => {
  const { state } = record ?? {};
  return {
    started: !!record && !isUncommitted(state),
    final: FINAL.includes(state),
    canRestore: ['TRASHED', 'POSTCHECK_PASSED', 'RESTORE_REQUIRED'].includes(state),
    canGiveUp: !!record && !!newAssetId(record) && !isTrashStep(record) && NEXT[state].includes('FAILED_SAFE'),
    originalGone: state === 'FAILED_SAFE' && record.events.at(-1).message === ORIGINAL_GONE,
  };
};
const otherServer = record => `This replacement was started with IMMICH_URL set to ${record.server}. Start the video tool with that address to finish it.`;

const hasher = kind => async blob => {
  const hash = createHash(kind);
  for await (const chunk of blob.stream()) hash.update(chunk);
  return hash.digest('hex');
};
const sha1 = hasher('sha1');
const sha256 = hasher('sha256');
const files = {
  sha1,
  sha256,
  readBack: (client, assetId, candidate, { signal }) => compareStored(client, assetId, candidate, { signal }),
};
export const fileSha256 = async path => sha256(await openAsBlob(path));

export class Replacements {
  constructor({ queue, sessions, wait = sleep }) {
    Object.assign(this, { queue, sessions, wait, stores: new Map(), runs: new Map(), busy: new Set() });
  }

  storeOf(owner) {
    if (!this.stores.has(owner)) {
      const jobOf = record => this.queue.jobs.find(j => j.id === record.videoId && j.owner === owner);
      this.stores.set(owner, new JournalStore({
        dir: join(this.queue.folderOf({ owner }), 'journal'),
        filesOf: record => { const job = jobOf(record); return job ? { original: this.queue.originalOf(job), candidate: this.queue.copyOf(job) } : null; },
        drop: record => { const job = jobOf(record); if (job) this.queue.discard(job); },
      }));
    }
    return this.stores.get(owner);
  }

  options(owner, client) {
    return { client, store: this.storeOf(owner), wait: this.wait, files, lock: (scope, assetId, fn) => this.locked(`${owner}:${assetId}`, fn) };
  }

  async locked(name, fn) {
    if (this.busy.has(name)) throw new Error('The video tool is already working on this video.');
    this.busy.add(name);
    try {
      return await fn();
    } finally {
      this.busy.delete(name);
    }
  }

  isBusy(owner) {
    return this.runs.has(owner);
  }

  // What stands in the way of replacing with this sign-in, or null, and what
  // the page tells the user first.
  async check(session) {
    const info = session.client.state();
    const missing = missingPermissions(info.permissions, REPLACE_NEEDS);
    if (missing.length) return { problem: `To replace videos, the API key also needs: ${missing.join(', ')}.` };
    const trash = await this.sessions.use(session, client => client.trashSettings());
    return { problem: trashProblem(info, trash), days: trash.days };
  }

  // Starts videos that were approved, and goes on with ones that stopped.
  async start(session, ids) {
    const { problem } = await this.check(session);
    if (problem) throw new FileError(problem);
    const owner = session.userId;
    const jobs = ids.map(id => this.queue.find(id, owner));
    const run = this.runs.get(owner) ?? { waiting: [], stop: new AbortController() };
    // The sign-in that was just checked. An older one may have another key.
    run.session = session;
    if (run.stop.signal.aborted) throw new FileError('The replacement is stopping. Try again in a moment.');
    for (const job of jobs) {
      if (job.owner !== owner || job.status !== 'approved' || job.replace?.final || ['waiting', 'working'].includes(job.replace?.status)) continue;
      // `started`: the journal has a replacement that must be finished.
      job.replace = { ...job.replace, status: 'waiting', message: null };
      run.waiting.push(job);
    }
    // Without a wait in between, so a second call joins this run.
    if (!this.runs.has(owner) && run.waiting.length) {
      this.runs.set(owner, run);
      run.done = this.run(owner, run).catch(e => { this.runs.delete(owner); console.error(`Replacing stopped: ${e.message}`); });
    }
    await this.queue.changed();
  }

  stop(owner) {
    this.runs.get(owner)?.stop.abort();
  }

  async run(owner, run) {
    await this.queue.changed();
    let stopped = null;
    while (run.waiting.length) {
      const job = run.waiting.shift();
      if (stopped === null && run.stop.signal.aborted) stopped = 'Stopped.';
      const client = (this.sessions.isLive(run.session) ? run.session : this.sessions.of(owner, 'replace'))?.client;
      if (stopped === null && !client) stopped = 'You signed out.';
      if (stopped !== null) {
        const { started } = job.replace;
        job.replace = { ...job.replace, status: started ? 'attention' : 'kept', started, message: `Not ${started ? 'finished' : 'started'}. ${stopped}` };
      } else {
        job.replace = { ...job.replace, status: 'working', doing: 'Checking the video.' };
        this.queue.revision++;
        stopped = await this.one(owner, job, client, run.stop.signal);
      }
      await this.queue.changed();
    }
    this.runs.delete(owner);
    this.queue.revision++;
  }

  // Returns why the videos after this one must not start, or null.
  async one(owner, job, client, signal) {
    const store = this.storeOf(owner);
    try {
      let record = await store.latest(job.id);
      if (record && !isUncommitted(record.state) && !sameScope(record, scopeOf(client.state()))) {
        job.replace = { ...factsOf(record), canGiveUp: false, canRestore: false, status: 'attention', message: otherServer(record) };
        return null;
      }
      if (record && !sameScope(record, scopeOf(client.state()))) record = null;
      // Compressed again after an upload whose answer got lost.
      if (record?.state === 'CANDIDATE_STAGED' && sentBefore(record) && record.candidate.sha256 !== job.sha256) {
        const found = await client.findByChecksum(record.candidate.sha1, { signal });
        if (found && !found.isTrashed) {
          job.replace = { status: 'attention', message: `An earlier copy of this video, ${record.candidate.name}, arrived in Immich after all. The original is unchanged. Move that copy to the trash in Immich, then try again.` };
          return null;
        }
        record = null;
      }
      // A record whose file was sent once is kept: it recognises that file.
      if (!record || (isUncommitted(record.state) && !(record.state === 'CANDIDATE_STAGED' && sentBefore(record)))) {
        const made = await this.prepare(owner, job, client, signal);
        if (made.problem) {
          job.replace = { status: 'kept', message: inWords(made.problem) };
          return null;
        }
        record = made.record;
      }
      const item = itemForJob(record);
      const { stopped } = await replaceItems([item], {
        ...this.options(owner, client), signal,
        onUpdate: () => {
          const doing = inWords(item.doing).replace('…', '.');
          if (doing === job.replace.doing) return;
          job.replace = { ...job.replace, doing };
          this.queue.revision++;
        },
      });
      await this.show(owner, job, item);
      return stopped === null ? null : 'The replacement before it stopped.';
    } catch (e) {
      const stop = signal.aborted ? 'Stopped.' : inWords(e.message);
      // A journal that cannot be read says nothing new.
      const facts = await store.latest(job.id).then(factsOf, () => ({ ...job.replace, canGiveUp: false }));
      job.replace = { ...facts, status: facts.started ? 'attention' : 'kept', doing: null, message: stop };
      return stop;
    }
  }

  // Puts the outcome in the list. item: from replace-run.js.
  async show(owner, job, item) {
    const record = await this.storeOf(owner).latest(job.id);
    const state = record?.state;
    if (state === 'COMPLETE') {
      job.status = 'replaced';
      job.replace = { status: 'done', started: true, final: true };
      return;
    }
    job.replace = {
      // 'waiting' there means that Immich needs more time. Here it means that
      // the replacement has not started yet.
      status: state === 'RESTORED' ? 'restored' : item.status === 'waiting' ? 'attention' : item.status,
      message: inWords(item.message),
      ...factsOf(record),
    };
    // Nothing is left to do on this record, so its own message counts.
    if (job.replace.final) job.replace.message = inWords(record.events.at(-1).message) || job.replace.message;
  }

  // Checks both files and the asset, and writes the first record of the
  // journal. Only reads from Immich. Returns { record } or { problem }.
  async prepare(owner, job, client, signal) {
    const [original, copy] = [this.queue.originalOf(job), this.queue.copyOf(job)];
    if (!existsSync(original) || !existsSync(copy)) return { problem: 'Its files are no longer in the working folder. Compress it again.' };
    const candidate = await openAsBlob(copy);
    const candidateSha256 = await sha256(candidate);
    if (candidateSha256 !== job.sha256) return { problem: 'The copy is not the file that was compressed and checked. Compress it again.' };
    signal.throwIfAborted();

    const info = client.state();
    const [asset, albums, faces] = await Promise.all([
      client.asset(job.assetId, { signal }), client.albums({ assetId: job.assetId, signal }), client.faces(job.assetId, { signal }),
    ]);
    const reason = videoReason(asset, owner);
    if (reason) return { problem: `${reason}.` };
    const originalSha1 = await sha1(await openAsBlob(original));
    if (Buffer.from(originalSha1, 'hex').toString('base64') !== asset.checksum) return { problem: 'The original changed in Immich after it was downloaded. Compress it again.' };
    const [albumProblem, stack] = await Promise.all([sharedAlbumProblem(client, albums, asset.id, { signal }), findStack(client, asset, { signal })]);
    if (albumProblem || stack.problem) return { problem: albumProblem ?? stack.problem };

    const snapshot = snapshotOf(asset, albums, faces, null, stack.stack);
    const at = new Date().toISOString();
    const record = {
      id: randomUUID(),
      videoId: job.id,
      ...scopeOf(info),
      state: 'CANDIDATE_STAGED',
      createdAt: at,
      updatedAt: at,
      source: { assetId: asset.id, name: asset.originalFileName, mime: asset.originalMimeType, bytes: job.size, sha1: originalSha1, checksum: asset.checksum },
      candidate: {
        name: uploadName(asset.originalFileName), mime: 'video/mp4', bytes: candidate.size, sha1: await sha1(candidate), sha256: candidateSha256,
        kind: 'compressed', quality: job.result?.quality ?? null, encoder: 'svt-av1', score: job.result?.score ?? null, algorithm: 'ssimulacra2', scope: 'sampled', metadataFields: [],
      },
      snapshot,
      fingerprint: await fingerprintOf(snapshot),
      immichVersion: info.version,
      events: [journalEvent('SOURCE_VERIFIED', at), journalEvent('CANDIDATE_STAGED', at)],
    };
    signal.throwIfAborted();
    if (!await this.storeOf(owner).stage(record)) return { problem: 'Another replacement of the same original is not finished.' };
    return { record };
  }

  // The record of a video that no run is working on.
  async recordFor(session, id) {
    if (this.runs.has(session.userId)) throw new FileError('Wait until the replacements that run are done.');
    const record = await this.storeOf(session.userId).latest(id);
    if (!record) throw new FileError('No replacement of this video was started.');
    if (!sameScope(record, scopeOf(session.client.state()))) throw new FileError(otherServer(record));
    return record;
  }

  // Ends a replacement that cannot be finished, before the trash step. Both
  // videos stay in Immich.
  async giveUp(session, id) {
    const job = this.queue.find(id, session.userId);
    const record = await this.recordFor(session, id);
    if (!factsOf(record).canGiveUp) throw new FileError('This replacement cannot be ended now. Finish it first.');
    await this.locked(`${session.userId}:${job.assetId}`, async () => {
      const gone = await this.sessions.use(session, client => client.asset(job.assetId).then(() => false, e => { if (isGone(e)) return true; throw e; }));
      const message = gone ? ORIGINAL_GONE : 'You ended this replacement. The original is unchanged, and the compressed video is in Immich too. Delete the one you do not need there.';
      const ended = await recordStep(record.id, scopeOf(session.client.state()), 'FAILED_SAFE', { message }, { store: this.storeOf(session.userId) });
      job.replace = { ...factsOf(ended), status: 'attention', message: inWords(message) };
    });
    await this.queue.changed();
  }

  // Takes an original out of the trash. The new video stays in Immich.
  async restore(session, id) {
    const job = this.queue.find(id, session.userId);
    const record = await this.recordFor(session, id);
    if (!canRestore(record, session.client.state())) throw new FileError('The original cannot be restored now. The API key needs asset.delete.');
    const result = await restoreOriginal(record, this.options(session.userId, session.client));
    if (!result.ok) {
      job.replace = { ...job.replace, message: inWords(result.message) };
      await this.queue.changed();
      throw new FileError(inWords(result.message));
    }
    job.replace = { status: 'restored', started: true, final: true, message: inWords(result.message) };
    await this.queue.changed();
  }

  // After a start of the server: what the journal says about replacements
  // that were under way.
  async recover() {
    await this.findLost();
    for (const job of this.queue.jobs) {
      if (!['waiting', 'working'].includes(job.replace?.status)) continue;
      try {
        const record = await this.storeOf(job.owner).latest(job.id);
        const { state } = record ?? {};
        const last = record && inWords(record.events.at(-1).message);
        if (state === 'COMPLETE') Object.assign(job, { status: 'replaced', replace: { status: 'done', started: true, final: true } });
        else if (!record || isUncommitted(state)) job.replace = { status: 'kept', message: 'Not replaced, because the video tool stopped. You can try again.' };
        else job.replace = { ...factsOf(record), status: state === 'RESTORED' ? 'restored' : 'attention', message: (FINAL.includes(state) && last) || 'The replacement was interrupted. Finish it to check where it stands.' };
      } catch (e) {
        job.replace = { status: 'attention', started: true, message: e.message };
      }
    }
    await this.queue.changed();
  }

  // Puts videos back that the list lost, for example when its file was
  // damaged, while their replacement is not finished.
  async findLost() {
    for (const owner of (await readdir(this.queue.users).catch(() => [])).filter(name => UUID.test(name))) {
      const records = await this.storeOf(owner).all().catch(e => { console.error(e.message); return []; });
      for (const r of records) {
        const { started, final } = factsOf(r);
        if (!started || final || this.queue.jobs.some(j => j.id === r.videoId)) continue;
        this.queue.jobs.push({
          id: r.videoId, owner, assetId: r.source.assetId, name: r.source.name, size: r.source.bytes, status: 'approved', sha256: r.candidate.sha256,
          result: { bytes: r.source.bytes, newBytes: r.candidate.bytes, score: r.candidate.score, quality: r.candidate.quality, samples: [] },
          replace: { status: 'working', started: true },
        });
      }
    }
  }

  // The journal has every step, so a run that does not end in time can be
  // finished after the next start.
  async close() {
    const runs = [...this.runs.values()];
    for (const run of runs) run.stop.abort();
    let timer;
    await Promise.race([Promise.allSettled(runs.map(r => r.done)), new Promise(r => { timer = setTimeout(r, 3000); })]);
    clearTimeout(timer);
  }
}
