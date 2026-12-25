// Moves an original to the Immich trash once its new asset has everything,
// and brings it back (A11, spec 10.7 and 10.8).
//
// One original at a time. The request always says force: false, and is sent
// only when Immich says right before it that its trash is on. Nothing here
// deletes for good or empties the trash.
import { compareAssets, compareNow, explain, liveProblem, readTarget, settle, targetProblem } from './copy-values.js';
import { TRASH_PERMISSIONS, missingPermissions } from './permissions.js';
import { stackNow } from './stack.js';
import { NEXT, isTrashStep, newAssetId } from './journal.js';
import { ensureMark } from './origin-mark.js';
import { Halt, context, guarded, halting, inTurn, isAbort, isGone, ORIGINAL_GONE } from './steps.js';

// How often to look whether a request with a lost answer has worked.
const READ_WAITS = [2000, 5000, 10000];
// Immich makes the preview of a video after other work, which can take a while.
const VIDEO_PREVIEW_WAITS = [5000, 10000, 20000, 40000, 60000];

// Why this connection cannot move originals to the trash, or null. trash: the
// client's trashSettings(), or null when they could not be read.
export function trashProblem(info, trash) {
  if (info.mode !== 'replace') return 'This connection only reads from Immich.';
  const missing = missingPermissions(info.permissions, TRASH_PERMISSIONS);
  if (missing.length) return `The API key also needs: ${missing.join(', ')}.`;
  if (!trash) return 'The trash settings of Immich could not be read.';
  if (trash.maintenance) return 'Immich is in maintenance mode.';
  if (!trash.enabled || !(trash.days >= 1)) return 'The trash is off in Immich, so originals would be deleted for good.';
  return null;
}

// 'trashed', 'live' or 'gone'.
async function whereIs(c, assetId) {
  try {
    return (await c.client.asset(assetId, { signal: c.signal })).isTrashed ? 'trashed' : 'live';
  } catch (err) {
    if (isGone(err)) return 'gone';
    throw err;
  }
}
// Believes "gone" only when Immich says it twice in a row.
export async function waitFor(c, assetId, wanted) {
  let where;
  for (const ms of [0, ...READ_WAITS]) {
    if (ms) await c.wait(ms, c.signal);
    const before = where;
    where = await whereIs(c, assetId);
    if (where === wanted || (where === 'gone' && before === 'gone')) break;
  }
  return where;
}

// The app's own copies are not needed any more: the new file was compared
// with Immich's, and the original is in the trash.
async function complete(c, job) {
  await c.store.dropFiles(job.id, c.scope);
  return { ok: true, job: await c.step(job, 'COMPLETE'), message: 'The original is in the trash, and the new photo still has everything.' };
}

// From TRASHED to COMPLETE: the new asset must still have what it had.
// before: { source, links } from right before the trash request. After a
// reload it is null. Immich may not list the albums of a trashed photo, so
// the ones in the journal are used then.
async function checkAfter(c, job, before) {
  const assetId = newAssetId(job);
  let source = before?.source;
  if (!source) {
    const [asset, faces] = await Promise.all([
      c.client.asset(job.source.assetId, { signal: c.signal }), c.client.faces(job.source.assetId, { signal: c.signal }),
    ]);
    source = { asset, faces, albums: job.snapshot.albums.ids.map(id => ({ id, albumThumbnailAssetId: null })) };
  }
  const wasCover = source.albums.filter(a => a.albumThumbnailAssetId === assetId).map(a => a.id);
  const hadLinks = new Set((before?.links ?? []).filter(l => l.assetIds.includes(assetId)).map(l => l.id));
  const diff = await settle(c, async () => {
    const target = await readTarget(c, assetId);
    const problem = target ? targetProblem(c, job, target.asset) : 'The new asset is no longer in Immich.';
    if (problem) throw new Halt('RESTORE_REQUIRED', `${problem} Restore the original.`);
    const links = hadLinks.size ? await c.client.sharedLinks({ signal: c.signal }) : [];
    // A link that held the new asset before has to hold it now.
    const now = links.map(l => ({ ...l, assetIds: hadLinks.has(l.id) ? [...l.assetIds, source.asset.id] : l.assetIds }));
    const [videoProblem, stack] = await Promise.all([liveProblem(c, job), stackNow(c.client, job, { signal: c.signal })]);
    // In the trash: the stack no longer lists the original.
    const out = compareAssets({ ...source, asset: { ...source.asset, isTrashed: true }, videoProblem, stack }, target, now, job);
    if (target.albums.some(a => wasCover.includes(a.id) && a.albumThumbnailAssetId !== assetId)) out.missing.push('album cover');
    return out;
  });
  if (diff.missing.length || diff.problems.length) {
    throw new Halt('RESTORE_REQUIRED', `The original is in the trash, but the new photo is not complete. ${explain(diff)} Check it again or restore the original.`);
  }
  return complete(c, await c.step(job, 'POSTCHECK_PASSED', { assetId }));
}

// For a record where the trash request may or may not have worked, or the
// check after it did not finish.
export async function resumeTrash(c, job) {
  return halting(c, job, async () => {
    if (job.state === 'POSTCHECK_PASSED') return complete(c, job);
    const where = await waitFor(c, job.source.assetId, 'trashed');
    let at = job;
    const unclear = async () => { if (at.state !== 'NEEDS_RECONCILIATION') at = await c.step(at, 'NEEDS_RECONCILIATION'); };
    if (where === 'gone') {
      await unclear();
      throw new Halt('FAILED_SAFE', ORIGINAL_GONE);
    }
    if (where === 'live') {
      if (at.state === 'TRASHED') at = await c.step(at, 'RESTORE_REQUIRED');
      if (at.state === 'RESTORE_REQUIRED') {
        return { ok: true, job: await c.step(at, 'RESTORED', { step: 'found restored' }), message: 'The original is not in the trash any more. Both photos are in Immich.' };
      }
      await unclear();
      at = await c.step(at, 'VERIFYING');
      throw new Halt('PAUSED', 'Immich did not move the original to the trash. Check it again before the next try.');
    }
    if (at.state !== 'TRASHED') {
      await unclear();
      at = await c.step(at, 'TRASHED', { step: 'found in the trash' });
    }
    return checkAfter(c, at, null);
  });
}

async function trashLocked(c, id) {
  // Once the request is sent, a stop waits until this photo is checked.
  const sure = { ...c, signal: undefined };
  const job = await c.stored(id);
  if (job?.state !== 'VERIFIED') return { ok: false, job, message: 'It changed after you confirmed the list, so it was left out.' };
  return halting(c, job, async () => {
    // Anything that stops here leaves the original where it is.
    const problem = trashProblem(c.client.state(), await c.client.trashSettings({ signal: c.signal }));
    if (problem) return { ok: false, stop: true, job, message: problem };
    const assetId = newAssetId(job);
    // Immich can only make this picture when it can read the new file.
    const waits = job.source.mime.startsWith('video/') ? [...VIDEO_PREVIEW_WAITS] : [];
    for (;;) {
      try {
        await c.client.thumbnail(assetId, 'preview', { signal: c.signal });
        break;
      } catch (err) {
        if (isAbort(err)) throw err;
        if (!waits.length) throw new Halt('PAUSED', `Immich shows no preview of the new photo, so the original stays. ${err.message}`, { stop: false });
        await c.wait(waits.shift(), c.signal);
      }
    }

    // After the wait for the preview, because Immich can change meanwhile.
    const memo = {};
    const diff = await compareNow(c, job, assetId, memo);
    if (diff.missing.length || diff.problems.length) {
      throw new Halt('PAUSED', `The two photos differ now, so the original stays. ${explain(diff)}`, { stop: false });
    }

    // The original's checksum, to recognise it when a phone uploads it again.
    if (await ensureMark(c.client, assetId, job, { signal: c.signal })) {
      await c.store.update(job.id, c.scope, j => ({ ...j, markedAt: new Date(c.now()).toISOString() }));
    }

    if (c.signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    let at = await c.step(job, 'TRASH_INTENT', { assetId: job.source.assetId });
    try {
      // No stop signal: a request that is under way is allowed to finish.
      await c.client.trashAsset(job.source.assetId);
    } catch (err) {
      // Disconnected: Immich cannot be asked now, and the journal says so.
      if (isAbort(err)) throw err;
      at = await c.step(at, 'NEEDS_RECONCILIATION', { message: err?.message || String(err) });
    }
    if (at.state !== 'TRASH_INTENT' || (await waitFor(sure, job.source.assetId, 'trashed')) !== 'trashed') {
      return { ...await resumeTrash(sure, at), stop: true };
    }
    at = await c.step(at, 'TRASHED');
    return checkAfter(sure, at, memo);
  });
}

// The confirmed photos, one after the other. confirmed: [{ id, assetId }].
export function trashBatch(confirmed, options = {}) {
  const c = context(options);
  return inTurn(confirmed, options, ({ id, assetId }) => guarded(c, id, assetId, () => trashLocked(c, id)));
}

// Whether a replacement can be ended before the trash step. Both photos stay.
export const canGiveUp = job => !!newAssetId(job) && !isTrashStep(job) && NEXT[job.state].includes('FAILED_SAFE');

// Ends a replacement that cannot be finished. Changes nothing in Immich.
export async function giveUp(job, options = {}) {
  const c = context(options);
  return guarded(c, job.id, job.source.assetId, async () => {
    const now = await c.stored(job.id);
    if (!now || !canGiveUp(now)) return { ok: false, job: now, message: 'This replacement cannot be ended now. Finish it first.' };
    const where = await whereIs(c, job.source.assetId);
    const message = {
      gone: ORIGINAL_GONE,
      trashed: 'You ended this replacement. The new photo is in Immich, and the original was already in the trash.',
      live: 'You ended this replacement. The original stays, and the new photo is in Immich too. Delete the one you do not need there.',
    }[where];
    return { ok: true, job: await c.step(now, 'FAILED_SAFE', { message }), message };
  });
}

const RESTORABLE = new Set(['TRASHED', 'POSTCHECK_PASSED', 'COMPLETE', 'RESTORE_REQUIRED']);
export const canRestore = (job, info) => RESTORABLE.has(job.state) && info.mode === 'replace' && missingPermissions(info.permissions, ['asset.delete']).length === 0;

// Takes one original out of the trash. The new asset stays.
export async function restoreOriginal(job, options = {}) {
  const c = context(options);
  const { assetId } = job.source;
  return guarded(c, job.id, assetId, async () => {
    const now = await c.stored(job.id);
    if (!now || !canRestore(now, c.client.state())) return { ok: false, job: now, message: 'The original cannot be restored with this connection.' };
    const where = await whereIs(c, assetId);
    if (where === 'gone') return { ok: false, job: now, message: 'Immich has already deleted the original from its trash, so it cannot be restored.' };
    let at = await c.step(now, 'RESTORE_REQUIRED', { step: 'restore asked for' });
    let failed = '';
    if (where === 'trashed') {
      try {
        await c.client.restoreAsset(assetId);
      } catch (err) {
        if (isAbort(err)) throw err;
        failed = ` ${err?.message || err}`;
      }
      if ((await waitFor(c, assetId, 'live')) !== 'live') return { ok: false, job: at, message: `The original is still in the trash.${failed} Try again, or restore it in Immich.` };
    }
    at = await c.step(at, 'RESTORED', { assetId });
    return { ok: true, job: at, message: 'The original is back from the trash. The new photo is still in Immich too.' };
  });
}
