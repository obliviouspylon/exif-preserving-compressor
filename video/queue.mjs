// The page's jobs. One video is compressed at a time. A finished copy waits in
// the working folder until the user approves it; only then does it go next to
// the original. The list is saved after each change, so it survives a restart.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { copyPath, FileError, isVideo } from './files.mjs';
import { publish } from './pipeline.mjs';

// queued -> running -> ready -> approved or rejected
//                   -> kept, failed or stopped
const AGAIN = ['kept', 'failed', 'stopped', 'rejected'];
const FINISHED = ['ready', 'kept', 'approved', 'rejected'];

export class Queue {
  // The revision starts at the time, so an open page notices a restart.
  // compress({ input, output, workDir, signal, onProgress }) returns what
  // compressVideo() returns.
  constructor({ dir, compress }) {
    Object.assign(this, { dir, compress, jobs: [], paused: false, revision: Date.now(), current: null, saving: Promise.resolve() });
    this.file = join(dir, 'queue.json');
    this.copies = join(dir, 'copies');
    this.temporary = join(dir, 'temporary');
  }

  async load() {
    await rm(this.temporary, { recursive: true, force: true });
    await mkdir(this.copies, { recursive: true });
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
      if (job.status === 'ready' && !existsSync(this.copyOf(job))) Object.assign(job, { status: 'failed', reason: 'The finished copy is missing.' });
    }
    // The user decides when a long list goes on after a restart.
    // Copies that nobody waits for any more.
    const wanted = new Set(this.jobs.filter(j => j.status === 'ready').map(j => `${j.id}.mp4`));
    if (!damaged) for (const name of await readdir(this.copies)) if (!wanted.has(name)) await rm(join(this.copies, name), { force: true }).catch(() => {});
    this.paused = this.jobs.some(j => j.status === 'queued');
    this.loaded = true;
    this.revision++;
  }

  copyOf(job) {
    return join(this.copies, `${job.id}.mp4`);
  }

  // Deletes a copy that is no longer needed. Windows refuses while a program
  // still reads it. Then it stays until the next start, when load() sweeps.
  discard(job) {
    this.discarding = Promise.allSettled([this.discarding, rm(this.copyOf(job), { force: true, maxRetries: 5, retryDelay: 100 })]);
  }

  find(id) {
    const job = this.jobs.find(j => j.id === id);
    if (!job) throw new FileError('This video is no longer in the list.');
    return job;
  }

  // One write after the other, each complete before it takes the name.
  changed() {
    this.revision++;
    const text = JSON.stringify(this.jobs);
    this.saving = this.saving.then(async () => {
      await writeFile(`${this.file}.new`, text);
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

  pause(paused) {
    this.paused = paused;
    this.revision++;
    this.next();
  }

  // Starts the next video when nothing runs.
  next() {
    if (this.current || this.paused || this.closed) return;
    const job = this.jobs.find(j => j.status === 'queued');
    if (job) this.running = this.runJob(job);
  }

  async runJob(job) {
    const stop = new AbortController();
    this.current = { job, stop, step: 'Starting', done: null, began: Date.now() };
    job.status = 'running';
    this.changed();
    let result;
    try {
      const info = await stat(job.input).catch(() => null);
      if (!info) result = { status: 'failed', reason: 'The original is no longer there.' };
      else {
        Object.assign(job, { size: info.size, mtimeMs: info.mtimeMs });
        // A late deletion must not hit the new copy.
        await this.discarding;
        await rm(this.copyOf(job), { force: true, maxRetries: 10, retryDelay: 100 });
        // Stopped before the compression could listen for it.
        stop.signal.throwIfAborted();
        result = await this.compress({
          input: job.input, output: this.copyOf(job), workDir: this.temporary, signal: stop.signal,
          onProgress: p => Object.assign(this.current, p),
        });
      }
    } catch (e) {
      result = stop.signal.aborted ? { status: 'stopped' } : { status: 'failed', reason: e.message };
    }
    const { status, ...rest } = result;
    if (this.closed && status === 'stopped') job.status = 'queued';
    else Object.assign(job, { status: status === 'compressed' ? 'ready' : status, reason: null, result: null, seconds: Math.round((Date.now() - this.current.began) / 1000) }, status === 'compressed' ? { result: rest } : { reason: rest.reason ?? null });
    this.current = null;
    await this.changed();
    this.next();
  }

  stop(id) {
    if (this.current?.job.id === id) this.current.stop.abort();
    else {
      const job = this.find(id);
      if (job.status === 'queued') job.status = 'stopped';
      return this.changed();
    }
  }

  // Puts the copy next to the original. The original is only read.
  async approve(id) {
    const job = this.find(id);
    if (job.status !== 'ready' || job.busy) throw new FileError(`${job.name} is not waiting for a decision.`);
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

  async reject(id) {
    const job = this.find(id);
    if (job.status !== 'ready' || job.busy) throw new FileError(`${job.name} is not waiting for a decision.`);
    job.status = 'rejected';
    this.discard(job);
    await this.changed();
  }

  async again(id) {
    const job = this.find(id);
    if (!AGAIN.includes(job.status)) throw new FileError(`${job.name} cannot be compressed again now.`);
    Object.assign(job, { status: 'queued', reason: null, result: null });
    await this.changed();
    this.next();
  }

  // Takes a video off the list. The original and an approved copy stay.
  async remove(id) {
    const job = this.find(id);
    if (job.status === 'running' || job.busy) throw new FileError('Stop this video first.');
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

  state(revision) {
    const { current } = this;
    return {
      revision: this.revision,
      paused: this.paused,
      current: current && { id: current.job.id, step: current.step, done: current.done },
      timeLeft: this.timeLeft(),
      ...(revision === this.revision ? {} : { jobs: this.jobs.map(({ busy, ...job }) => ({ ...job, folder: dirname(job.input) })) }),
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
