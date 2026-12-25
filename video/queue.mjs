// The page's jobs. One video is compressed at a time. A finished copy waits in
// the working folder until the user approves it; only then does it go next to
// the original. The list is saved after each change, so it survives a restart.
//
// A video from Immich has an `owner`, the Immich user who added it. Only that
// user sees it and decides about it. It is downloaded when its turn comes, and
// waits while its owner is not signed in. Its files stay in the working folder
// until it is replaced in Immich (replace.mjs) or taken off the list.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, parse } from 'node:path';
import { isUncommitted } from '../static/js/immich/replace-plan.js';
import { WaitError } from './download.mjs';
import { copyPath, FileError, isVideo } from './files.mjs';
import { publish } from './pipeline.mjs';
import { fileSha256 } from './replace.mjs';

// queued -> running -> ready -> approved or rejected
//                   -> kept, failed or stopped
// An Immich video goes from approved to replaced.
const AGAIN = ['kept', 'failed', 'stopped', 'rejected'];
const MAX_WAITING = 1000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FINISHED = ['ready', 'kept', 'approved', 'rejected', 'replaced'];
// Started in Immich, and not at an end.
const DONE_WITH_FILES = ['COMPLETE', 'RESTORED'];
const isOpen = job => ['waiting', 'working'].includes(job.replace?.status) || (!!job.replace?.started && !job.replace.final);

const visible = (job, user) => !job.owner || job.owner === user;

export class Queue {
  // The revision starts at the time, so an open page notices a restart.
  // compress({ input, output, workDir, signal, onProgress }) returns what
  // compressVideo() returns. signedIn(owner) says whether a video of that user
  // can be downloaded now, and download({ job, output, signal, onProgress })
  // does it.
  constructor({ dir, compress, signedIn = () => false, download = null }) {
    Object.assign(this, { dir, compress, signedIn, download, notice: null, jobs: [], paused: false, revision: Date.now(), current: null, saving: Promise.resolve() });
    this.file = join(dir, 'queue.json');
    this.users = join(dir, 'users');
    this.temporary = join(dir, 'temporary');
  }

  async load() {
    await rm(this.temporary, { recursive: true, force: true });
    await mkdir(join(this.dir, 'copies'), { recursive: true });
    await mkdir(this.users, { recursive: true });
    const text = await readFile(this.file, 'utf8').catch(e => { if (e.code === 'ENOENT') return '[]'; throw e; });
    let damaged = false;
    try {
      this.jobs = JSON.parse(text);
    } catch {
      await rename(this.file, `${this.file}.damaged`);
      damaged = true;
      console.error(`The saved list is damaged. It was renamed to ${this.file}.damaged.`);
    }
    for (const job of this.jobs) {
      if (job.status === 'running') job.status = 'queued';
      if (job.status === 'ready' && !(existsSync(this.copyOf(job)) && existsSync(job.owner ? this.originalOf(job) : this.copyOf(job)))) Object.assign(job, { status: 'failed', reason: 'The working files are missing.' });
    }
    // Files that nobody waits for any more.
    if (!damaged) await this.sweep();
    // The user decides when a long list goes on after a restart.
    this.paused = this.jobs.some(j => j.status === 'queued');
    this.loaded = true;
    this.revision++;
  }

  // The IDs of an owner's videos whose files a replacement still needs, from
  // the journal. The list may have lost them. Null when it cannot be read.
  async journaled(owner) {
    const dir = join(this.users, owner, 'journal');
    try {
      const names = await readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
      const records = await Promise.all(names.filter(f => f.endsWith('.json')).map(async f => JSON.parse(await readFile(join(dir, f), 'utf8'))));
      return new Set(records.filter(r => !isUncommitted(r.state) && !DONE_WITH_FILES.includes(r.state)).map(r => r.videoId));
    } catch {
      return null;
    }
  }

  async sweep() {
    const wanted = new Set(this.jobs.flatMap(j => [
      ...(j.status === 'ready' || (j.owner && j.status === 'approved') ? [this.copyOf(j)] : []),
      ...(j.owner && ['ready', 'approved'].includes(j.status) ? [this.originalOf(j)] : []),
    ]));
    const owners = await readdir(this.users);
    for (const owner of [null, ...owners]) {
      const needed = owner === null ? new Set() : await this.journaled(owner);
      if (!needed) continue;
      for (const folder of ['copies', 'originals'].map(d => join(owner === null ? this.dir : join(this.users, owner), d))) {
        for (const name of await readdir(folder).catch(() => [])) {
          if (!wanted.has(join(folder, name)) && !needed.has(parse(name).name)) await rm(join(folder, name), { force: true }).catch(() => {});
        }
      }
    }
  }

  folderOf(job) {
    if (!job.owner) return this.dir;
    if (!UUID.test(job.owner)) throw new FileError('This video has no valid owner.');
    return join(this.users, job.owner);
  }

  copyOf(job) {
    return join(this.folderOf(job), 'copies', `${job.id}.mp4`);
  }

  // The file to compress and to compare with.
  originalOf(job) {
    return job.owner ? join(this.folderOf(job), 'originals', `${job.id}${extname(job.name).toLowerCase()}`) : job.input;
  }

  // Deletes a copy that is no longer needed. Windows refuses while a program
  // still reads it. Then it stays until the next start, when load() sweeps.
  discard(job) {
    const files = [this.copyOf(job), ...(job.owner ? [this.originalOf(job)] : [])];
    this.discarding = Promise.allSettled([this.discarding, ...files.map(f => rm(f, { force: true, maxRetries: 5, retryDelay: 100 }))]);
  }

  // `user` is the Immich user of the request, or null. A video of someone
  // else looks like one that does not exist.
  find(id, user = null) {
    const job = this.jobs.find(j => j.id === id && visible(j, user));
    if (!job) throw new FileError('This video is no longer in the list.');
    return job;
  }

  // One write after the other, each complete before it takes the name.
  changed() {
    this.revision++;
    const text = JSON.stringify(this.jobs);
    this.saving = this.saving.then(async () => {
      const file = await open(`${this.file}.new`, 'w');
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(`${this.file}.new`, this.file);
    }).catch(e => { console.error(`The list could not be saved: ${e.message}`); });
    return this.saving;
  }

  // Returns { added, skipped: [{ name, reason }] }.
  async add(paths) {
    if (!this.loaded) throw new FileError('The video server is still starting. Try again.');
    const skipped = [];
    let added = 0;
    for (const input of paths) {
      const name = basename(String(input));
      const skip = reason => { skipped.push({ name, reason }); };
      const info = typeof input === 'string' && isAbsolute(input) && isVideo(name) ? await stat(input).catch(() => null) : null;
      if (!info?.isFile()) skip('It is not a video file.');
      else if (existsSync(copyPath(input))) skip('It already has a copy in the folder "compressed".');
      else if (this.jobs.some(j => j.input === input && j.status !== 'approved')) skip('It is already in the list.');
      else {
        this.jobs.push({ id: randomUUID(), input, name, size: info.size, mtimeMs: info.mtimeMs, status: 'queued' });
        added++;
      }
    }
    if (added) await this.changed();
    this.next();
    return { added, skipped };
  }

  // Adds videos from Immich: [{ id, name, size }] as the server read them.
  async addFromImmich(videos, owner) {
    if (!this.loaded) throw new FileError('The video server is still starting. Try again.');
    const skipped = [];
    let added = 0;
    let waiting = this.jobs.filter(j => j.owner === owner && j.status === 'queued').length;
    for (const { id, name, size, reason } of videos) {
      const skip = text => { skipped.push({ name, reason: text }); };
      if (reason) skip(`${reason}.`);
      else if (this.hasAsset(id, owner)) skip('It is already in the list.');
      else if (waiting >= MAX_WAITING) skip(`Only ${MAX_WAITING} videos can wait at a time.`);
      else {
        this.jobs.push({ id: randomUUID(), owner, assetId: id, name, size, status: 'queued' });
        added++;
        waiting++;
      }
    }
    if (added) await this.changed();
    this.next();
    return { added, skipped };
  }

  hasAsset(assetId, owner) {
    return this.jobs.some(j => j.owner === owner && j.assetId === assetId);
  }

  // Whether this user's Immich key is still needed for the list.
  isBusy(owner) {
    return this.current?.job.owner === owner || (!this.paused && this.jobs.some(j => j.owner === owner && j.status === 'queued'));
  }

  // Someone signed in or out: every open page reads the list again.
  usersChanged() {
    this.revision++;
    if (this.loaded) this.next();
  }

  pause(paused) {
    this.paused = paused;
    this.notice = null;
    this.revision++;
    this.next();
  }

  // Starts the next video when nothing runs.
  next() {
    if (this.current || this.paused || this.closed) return;
    const job = this.jobs.find(j => j.status === 'queued' && (!j.owner || this.signedIn(j.owner)));
    if (job) this.running = this.runJob(job);
  }

  async runJob(job) {
    const stop = new AbortController();
    this.current = { job, stop, step: 'Starting', done: null, began: Date.now() };
    job.status = 'running';
    this.changed();
    let result;
    try {
      const input = this.originalOf(job);
      if (job.owner) {
        await this.discarding;
        this.current.step = 'Downloading';
        await this.download({ job, output: input, signal: stop.signal, onProgress: done => Object.assign(this.current, { done }) });
        Object.assign(this.current, { step: 'Starting', done: null });
      }
      const info = await stat(input).catch(() => null);
      if (!info) result = { status: 'failed', reason: 'The original is no longer there.' };
      else {
        Object.assign(job, { size: info.size, mtimeMs: info.mtimeMs });
        // A late deletion must not hit the new copy.
        await this.discarding;
        await mkdir(dirname(this.copyOf(job)), { recursive: true });
        await rm(this.copyOf(job), { force: true, maxRetries: 10, retryDelay: 100 });
        // Stopped before the compression could listen for it.
        stop.signal.throwIfAborted();
        result = await this.compress({
          input, output: this.copyOf(job), workDir: this.temporary, signal: stop.signal,
          onProgress: p => Object.assign(this.current, p),
        });
        // The file that may later go to Immich.
        if (job.owner && result.status === 'compressed') job.sha256 = await fileSha256(this.copyOf(job));
      }
    } catch (e) {
      if (stop.signal.aborted) result = { status: 'stopped' };
      else if (e instanceof WaitError) {
        this.paused = true;
        this.notice = `${e.message} Then press Continue.`;
        result = { status: 'queued' };
      } else if (job.owner && this.current.step === 'Downloading' && !this.signedIn(job.owner)) result = { status: 'queued' }; // the owner signed out
      else result = { status: 'failed', reason: e.message };
    }
    const { status, ...rest } = result;
    if (status === 'queued' || (this.closed && status === 'stopped')) job.status = 'queued';
    else Object.assign(job, { status: status === 'compressed' ? 'ready' : status, reason: null, result: null, seconds: Math.round((Date.now() - this.current.began) / 1000) }, status === 'compressed' ? { result: rest } : { reason: rest.reason ?? null });
    if (job.owner && job.status !== 'ready') this.discard(job);
    this.current = null;
    await this.changed();
    this.next();
  }

  stop(id, user) {
    const job = this.find(id, user);
    if (this.current?.job === job) this.current.stop.abort();
    else {
      if (job.status === 'queued') job.status = 'stopped';
      return this.changed();
    }
  }

  // Puts the copy next to the original. The original is only read. Both files
  // of an Immich video stay in the working folder.
  async approve(id, user) {
    const job = this.find(id, user);
    if (job.status !== 'ready' || job.busy) throw new FileError(`${job.name} is not waiting for a decision.`);
    if (job.owner) {
      job.status = 'approved';
      return this.changed();
    }
    job.busy = true;
    try {
      const info = await stat(job.input).catch(() => null);
      if (!info) throw new FileError(`The original of ${job.name} is no longer there, so the copy was not saved.`);
      if (info.size !== job.size || info.mtimeMs !== job.mtimeMs) throw new FileError(`${job.name} changed after it was compressed. Compress it again.`);
      const output = copyPath(job.input);
      await publish(this.copyOf(job), output, info).catch(e => {
        throw new FileError(e.code === 'EEXIST' ? `The folder "compressed" already has a file named ${basename(output)}.` : `The copy of ${job.name} could not be saved (${e.code ?? e.message}).`);
      });
      Object.assign(job, { status: 'approved', output });
      this.discard(job);
    } finally {
      delete job.busy;
      await this.changed();
    }
  }

  async reject(id, user) {
    const job = this.find(id, user);
    if (job.status !== 'ready' || job.busy) throw new FileError(`${job.name} is not waiting for a decision.`);
    job.status = 'rejected';
    this.discard(job);
    await this.changed();
  }

  async again(id, user) {
    const job = this.find(id, user);
    const notReplaced = job.status === 'approved' && job.replace?.status === 'kept' && !job.replace.started;
    if (!AGAIN.includes(job.status) && !notReplaced) throw new FileError(`${job.name} cannot be compressed again now.`);
    Object.assign(job, { status: 'queued', reason: null, result: null, replace: null });
    await this.changed();
    this.next();
  }

  // Takes a video off the list. The original stays, and so does an approved
  // copy next to it. An Immich video's copy in the working folder is deleted.
  // lastCopy: the user knows that Immich does not have the original any more.
  async remove(id, user, { lastCopy = false } = {}) {
    const job = this.find(id, user);
    if (job.status === 'running' || job.busy) throw new FileError('Stop this video first.');
    if (isOpen(job)) throw new FileError('Finish the replacement of this video in Immich first.');
    if (job.replace?.originalGone && !lastCopy) throw new FileError(`Immich no longer has the original of ${job.name}. Save it first, then confirm the removal.`);
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.discard(job);
    await this.changed();
  }

  // Seconds for the videos that wait, from the speed so far. Null before the
  // first video is finished.
  timeLeft() {
    const past = this.jobs.filter(j => FINISHED.includes(j.status) && j.seconds);
    const bytes = past.reduce((n, j) => n + j.size, 0);
    if (!bytes) return null;
    const rate = past.reduce((n, j) => n + j.seconds, 0) / bytes;
    const running = this.current ? Math.max(0, this.current.job.size * rate - (Date.now() - this.current.began) / 1000) : 0;
    return Math.round(running + rate * this.jobs.filter(j => j.status === 'queued').reduce((n, j) => n + j.size, 0));
  }

  // What one user may see. Other users' videos are only counted.
  state(revision, user = null) {
    const { current } = this;
    const shown = current && visible(current.job, user);
    const hidden = this.jobs.filter(j => !visible(j, user) && ['queued', 'running'].includes(j.status));
    return {
      revision: this.revision,
      paused: this.paused,
      notice: this.notice,
      others: hidden.length,
      othersRun: !!current && !shown,
      current: shown && { id: current.job.id, step: current.step, done: current.done },
      timeLeft: this.timeLeft(),
      ...(revision === this.revision ? {} : { jobs: this.jobs.filter(j => visible(j, user)).map(({ busy, owner, sha256, ...job }) => ({ ...job, fromImmich: !!owner })) }),
    };
  }

  async close() {
    this.closed = true;
    this.current?.stop.abort();
    await this.running;
    await this.discarding;
    await this.saving;
  }
}
