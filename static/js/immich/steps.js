// What the upload, the copying and the trash step share: the client, the
// journal and the lock for one photo, and how a photo stops halfway.
import { immich as defaultClient } from './client.js';
import { stageStore as defaultStore } from './stage-store.js';
import { recordStep } from './journal.js';
import { sameScope, scopeOf } from './replace-plan.js';
import { withAssetLock } from './browser-guards.js';
import { sleep } from './wait.js';

// files: how to hash a stored file and read one back from Immich, for files
// too large for memory (video/replace.mjs). upload.js has the defaults.
export function context(options) {
  const { client = defaultClient, store = defaultStore, wait = sleep, lock = withAssetLock, onStage = () => {}, now = Date.now, files = {}, signal } = options;
  const scope = scopeOf(client.state());
  if (!scope) throw new Error('Not connected to Immich.');
  const step = async (job, state, detail) => {
    const next = await recordStep(job.id, scope, state, detail, { store });
    onStage(next);
    return next;
  };
  const stored = async id => (await store.jobs(scope)).find(j => j.id === id) ?? null;
  return { client, store, wait, lock, now, files, signal, scope, step, stored };
}

export const isAbort = err => err?.name === 'AbortError';
// Immich answered and refused, so nothing was changed.
export const isRefusal = err => err?.status >= 400 && err.status < 500;
// The original left Immich for good, so the app's own copy may be the last.
export const ORIGINAL_GONE = 'The original is no longer in Immich, not even in the trash. This browser still has a copy. Save it now if you need it.';
// Whether a record ended that way, so its stored original must not be dropped
// without asking.
export const originalGone = job => job?.state === 'FAILED_SAFE' && job.events.at(-1).message === ORIGINAL_GONE;
// Immich answers 400 for an asset that does not exist any more.
export const isGone = err => err?.status === 400 || err?.status === 404;

// Ends the run for this photo without losing anything. stop: whether the rest
// of the batch should stop too. wait: Immich only needs more time.
export class Halt extends Error {
  constructor(state, message, { stop = true, wait = false } = {}) {
    super(message);
    this.state = state;
    this.stop = stop;
    this.wait = wait;
  }
}

// Runs fn on one photo. A Halt becomes the last step in the journal.
export async function halting(c, job, fn) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof Halt)) throw err;
    // fn may have written steps this copy of the record does not have. c.step
    // reads the stored one, so only the ID counts.
    return { ok: false, stop: err.stop, wait: err.wait, job: await c.step(job, err.state, { message: err.message }), message: err.message };
  }
}

// Runs fn on one photo under its lock. A stop or a lost connection becomes a
// result that says where the record stands.
export async function guarded(c, id, assetId, fn) {
  try {
    return await c.lock(c.scope, assetId, fn);
  } catch (err) {
    const job = sameScope(scopeOf(c.client.state()), c.scope) ? await c.stored(id) : null;
    return { ok: false, stop: true, id, job, message: isAbort(err) ? 'Stopped.' : err?.message || String(err) };
  }
}

// Runs one photo after the other. After anything unexpected the batch stops,
// so one fault cannot repeat itself over the whole list.
export async function inTurn(list, { onProgress = () => {}, signal }, run) {
  const results = [];
  for (const item of list) {
    if (signal?.aborted) break;
    onProgress({ done: results.length, total: list.length });
    const r = await run(item);
    results.push(r);
    if (r.stop) break;
  }
  onProgress({ done: results.length, total: list.length });
  return results;
}
