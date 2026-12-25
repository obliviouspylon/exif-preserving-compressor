// The journal of video replacements: one JSON file for each video, under
// users/<Immich user ID>/journal/. It follows the rules of the photo app's
// browser storage (static/js/immich/stage-store.js), so the same steps run on
// it. No API key is ever part of a record.
import { existsSync, openAsBlob } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isRemovable, sameScope } from '../static/js/immich/replace-plan.js';
import { FINISHED } from '../static/js/immich/stage-store.js';
import { UUID } from '../static/js/immich/routes.js';

export class JournalStore {
  // filesOf(record) returns { original, candidate }, the paths of the two
  // files, or null. drop(record) deletes both.
  constructor({ dir, filesOf, drop }) {
    Object.assign(this, { dir, filesOf, drop, records: null, last: Promise.resolve() });
  }

  // One after the other, so two changes never cross.
  inTurn(fn) {
    const result = this.last.then(async () => {
      this.records ??= await this.read();
      return fn();
    });
    this.last = result.catch(() => {});
    return result;
  }

  // A damaged record stops everything: it may be a replacement that is under
  // way, and starting it again could upload the video twice.
  async read() {
    const records = new Map();
    const names = await readdir(this.dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    for (const name of names.filter(n => n.endsWith('.json'))) {
      const path = join(this.dir, name);
      try {
        const record = JSON.parse(await readFile(path, 'utf8'));
        if (`${record.id}.json` !== name || !Array.isArray(record.events)) throw new Error('not a record');
        records.set(record.id, record);
      } catch {
        throw new Error(`The journal file ${path} cannot be read, so no video is replaced.`);
      }
    }
    return records;
  }

  // Resolves once the record is on the disk.
  async write(record) {
    if (!UUID.test(record.id)) throw new Error('The record has no valid ID.');
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${record.id}.json`);
    const file = await open(`${path}.new`, 'w');
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(`${path}.new`, path);
    this.records.set(record.id, record);
  }

  async delete(id) {
    await rm(join(this.dir, `${id}.json`), { force: true });
    this.records.delete(id);
  }

  own(id, scope) {
    const record = this.records.get(id);
    if (!record || !sameScope(record, scope)) throw new Error('This video is no longer in the journal.');
    return record;
  }

  // The latest record of a video in the list, or null.
  latest(videoId) {
    return this.inTurn(() => structuredClone([...this.records.values()].filter(r => r.videoId === videoId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null));
  }

  jobs(scope) {
    return this.inTurn(() => structuredClone([...this.records.values()].filter(r => sameScope(r, scope)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))));
  }

  // The latest record of every video.
  all() {
    return this.inTurn(() => structuredClone([...new Map([...this.records.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(r => [r.videoId, r])).values()]));
  }

  // False when a replacement of the same original is not finished.
  stage(record) {
    return this.inTurn(async () => {
      const earlier = [...this.records.values()].filter(r => sameScope(r, record) && r.source.assetId === record.source.assetId);
      // The caller has just read the original, and it is not in the trash. So
      // the user restored it after a finished replacement.
      if (earlier.some(r => !isRemovable(r.state) && r.state !== 'COMPLETE')) return false;
      for (const r of earlier) if (isRemovable(r.state)) await this.delete(r.id);
      await this.write(record);
      return true;
    });
  }

  update(id, scope, fn) {
    return this.inTurn(async () => {
      const next = fn(structuredClone(this.own(id, scope)));
      await this.write(next);
      return structuredClone(next);
    });
  }

  blob(id, kind) {
    return this.inTurn(async () => {
      const record = this.records.get(id);
      const path = record && this.filesOf(record)?.[kind];
      return path && existsSync(path) ? openAsBlob(path, { type: record[kind === 'original' ? 'source' : 'candidate'].mime }) : null;
    });
  }

  withFiles(ids) {
    return this.inTurn(() => new Set(ids.filter(id => {
      const files = this.records.has(id) && this.filesOf(this.records.get(id));
      return files && existsSync(files.original) && existsSync(files.candidate);
    })));
  }

  dropFiles(id, scope) {
    return this.inTurn(() => {
      const record = this.own(id, scope);
      if (!FINISHED.includes(record.state)) throw new Error('The files of this video are still needed.');
      this.drop(record);
    });
  }

  remove(ids, scope) {
    return this.inTurn(async () => {
      let removed = 0;
      for (const id of ids) {
        const record = this.records.get(id);
        if (!record || !sameScope(record, scope) || !isRemovable(record.state)) continue;
        await this.delete(id);
        removed++;
      }
      return removed;
    });
  }
}
