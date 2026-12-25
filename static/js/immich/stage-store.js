// The photos prepared for replacement, in this browser's IndexedDB (A07).
//
// `jobs` holds one record per photo, `blobs` the original and the new file.
// Records are read by server and account, so two people who use one browser
// never see each other's. No API key is ever part of a record. The files are
// not encrypted: a key kept next to them would add nothing.
import { isRemovable, sameScope } from './replace-plan.js';
import { isClearable } from './history.js';

const DB_NAME = 'immich-replace';
const DB_VERSION = 1;
// The original is in the trash and the new asset was checked after that.
export const FINISHED = ['POSTCHECK_PASSED', 'COMPLETE'];
export const BLOB_KINDS = ['original', 'candidate'];
const blobKey = (id, kind) => `${id}:${kind}`;

const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

let opening = null;
function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('jobs', { keyPath: 'id' }).createIndex('account', ['server', 'accountId']);
      db.createObjectStore('blobs');
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab with a newer version of the app must be able to upgrade.
      db.onversionchange = () => { db.close(); opening = null; };
      db.onclose = () => { opening = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(err => {
    opening = null;
    throw err;
  });
  return opening;
}

// Runs fn in one transaction. Resolves once the browser has committed it to
// disk, and not before, so a caller can rely on the record being there.
async function transact(mode, fn) {
  const db = await open();
  const tx = db.transaction(['jobs', 'blobs'], mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('The browser storage transaction was cancelled.'));
  });
  finished.catch(() => {});
  let result;
  try {
    result = await fn(tx.objectStore('jobs'), tx.objectStore('blobs'));
  } catch (err) {
    try { tx.abort(); } catch { /* already ended */ }
    throw err;
  }
  await finished;
  return result;
}

const accountJobs = (jobs, scope) => done(jobs.index('account').getAll([scope.server, scope.accountId]));

function removeOne(jobs, blobs, id) {
  jobs.delete(id);
  for (const kind of BLOB_KINDS) blobs.delete(blobKey(id, kind));
}

export const stageStore = {
  // Every record of one account, oldest first.
  async jobs(scope) {
    const list = await transact('readonly', jobs => accountJobs(jobs, scope));
    return list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  },

  // Saves a prepared photo with its files, and drops an earlier preparation
  // of the same original. Refuses when a replacement of it is not finished.
  // The caller has just read the original, and it is not in the trash. So
  // after a finished replacement, the user restored it in Immich.
  async stage(job, files) {
    await transact('readwrite', async (jobs, blobs) => {
      const earlier = (await accountJobs(jobs, job)).filter(j => j.source.assetId === job.source.assetId);
      if (earlier.some(j => !isRemovable(j.state) && j.state !== 'COMPLETE')) throw new Error('A replacement of this photo already started.');
      for (const j of earlier) if (isRemovable(j.state)) removeOne(jobs, blobs, j.id);
      jobs.put(job);
      for (const kind of BLOB_KINDS) blobs.put(files[kind], blobKey(job.id, kind));
    });
  },

  // Changes one record in one transaction: fn gets the stored record and
  // returns the new one. If fn throws, nothing is written.
  async update(id, scope, fn) {
    return transact('readwrite', async jobs => {
      const job = await done(jobs.get(id));
      if (!job || !sameScope(job, scope)) throw new Error('This photo is no longer in the journal.');
      const next = fn(job);
      jobs.put(next);
      return next;
    });
  },

  // Adds imported records. decide(record, stored records of the same photo)
  // says whether to take it. Records it replaces lose their files, unless it
  // is the same record. Returns how many were taken.
  async merge(records, scope, decide) {
    return transact('readwrite', async (jobs, blobs) => {
      let taken = 0;
      for (const record of records) {
        const stored = (await accountJobs(jobs, scope)).filter(j => j.source.assetId === record.source.assetId);
        if (!sameScope(record, scope) || !decide(record, stored)) continue;
        for (const j of stored) if (j.id !== record.id && isRemovable(j.state)) removeOne(jobs, blobs, j.id);
        jobs.put(record);
        taken++;
      }
      return taken;
    });
  },

  // The IDs whose original and new file are both stored.
  async withFiles(ids) {
    return transact('readonly', async (jobs, blobs) => {
      const keys = new Set(await done(blobs.getAllKeys()));
      return new Set(ids.filter(id => BLOB_KINDS.every(kind => keys.has(blobKey(id, kind)))));
    });
  },

  // The stored file, or null.
  async blob(id, kind) {
    return (await transact('readonly', (jobs, blobs) => done(blobs.get(blobKey(id, kind))))) ?? null;
  },

  // Removes both files of a finished replacement and keeps its record.
  async dropFiles(id, scope) {
    await transact('readwrite', async (jobs, blobs) => {
      const job = await done(jobs.get(id));
      if (!job || !sameScope(job, scope) || !FINISHED.includes(job.state)) throw new Error('The files of this photo are still needed.');
      for (const kind of BLOB_KINDS) blobs.delete(blobKey(id, kind));
    });
  },

  // Removes the finished records the history does not need. Returns how many.
  async clearHistory(scope) {
    return transact('readwrite', async (jobs, blobs) => {
      const going = (await accountJobs(jobs, scope)).filter(isClearable);
      for (const j of going) removeOne(jobs, blobs, j.id);
      return going.length;
    });
  },

  // Removes prepared photos of one account that no replacement has started
  // for. Returns how many it removed.
  async remove(ids, scope) {
    return transact('readwrite', async (jobs, blobs) => {
      let removed = 0;
      for (const id of ids) {
        const job = await done(jobs.get(id));
        if (!job || !sameScope(job, scope) || !isRemovable(job.state)) continue;
        removeOne(jobs, blobs, id);
        removed++;
      }
      return removed;
    });
  },
};
