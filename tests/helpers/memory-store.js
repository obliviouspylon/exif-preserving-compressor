// An in-memory stand-in for static/js/immich/stage-store.js, with the same
// rules, for Node tests. The real store is tested in the browsers.
import { isRemovable, sameScope } from '../../static/js/immich/replace-plan.js';
import { isClearable } from '../../static/js/immich/history.js';

export function memoryStore() {
  const jobs = new Map();
  const blobs = new Map();
  const drop = id => {
    jobs.delete(id);
    blobs.delete(`${id}:original`);
    blobs.delete(`${id}:candidate`);
  };
  return {
    all: jobs,
    async jobs(scope) {
      return [...jobs.values()].filter(j => sameScope(j, scope)).map(j => structuredClone(j)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async stage(job, files) {
      const earlier = [...jobs.values()].filter(j => sameScope(j, job) && j.source.assetId === job.source.assetId);
      if (earlier.some(j => !isRemovable(j.state) && j.state !== 'COMPLETE')) throw new Error('A replacement of this photo already started.');
      for (const j of earlier) if (isRemovable(j.state)) drop(j.id);
      jobs.set(job.id, structuredClone(job));
      blobs.set(`${job.id}:original`, files.original);
      blobs.set(`${job.id}:candidate`, files.candidate);
    },
    async update(id, scope, fn) {
      const job = jobs.get(id);
      if (!job || !sameScope(job, scope)) throw new Error('This photo is no longer in the journal.');
      const next = structuredClone(fn(structuredClone(job)));
      jobs.set(id, next);
      return next;
    },
    async blob(id, kind) { return blobs.get(`${id}:${kind}`) ?? null; },
    async withFiles(ids) { return new Set(ids.filter(id => blobs.has(`${id}:original`) && blobs.has(`${id}:candidate`))); },
    async dropFiles(id, scope) {
      const job = jobs.get(id);
      if (!job || !sameScope(job, scope) || !['POSTCHECK_PASSED', 'COMPLETE'].includes(job.state)) throw new Error('The files of this photo are still needed.');
      blobs.delete(`${id}:original`);
      blobs.delete(`${id}:candidate`);
    },
    async clearHistory(scope) {
      const going = [...jobs.values()].filter(j => sameScope(j, scope) && isClearable(j)).map(j => j.id);
      going.forEach(drop);
      return going.length;
    },
    async remove(ids, scope) {
      const going = ids.filter(id => jobs.has(id) && sameScope(jobs.get(id), scope) && isRemovable(jobs.get(id).state));
      going.forEach(drop);
      return going.length;
    },
  };
}
