// The "Prepare for Immich" page (A07, A08): what would be replaced, what is
// blocked and why, the files and the journal as downloads, and what is still
// missing before an upload may start. The upload (A09) starts only from the
// confirmation dialog, and nothing else on this page changes Immich. Server text is only ever set with textContent.
import { immich } from './client.js';
import { stageStore } from './stage-store.js';
import { preparePhotos } from './staging.js';
import {
  approvedBlob, isRemovable, isUncommitted, manifestTotals, readiness, replacementChoice, restoreList, scopeOf,
} from './replace-plan.js';
import { MAX_JOURNAL_BYTES, exportJournal, isUnclear, newAssetId, readJournal, shouldImport } from './journal.js';
import { hasRoomFor, isPersistent, requestPersistence, withBatchLock } from './browser-guards.js';
import { canFinish, finishBatch, uploadBatch } from './upload.js';
import { initReturned } from './returned-ui.js';
import { originalGone } from './steps.js';
import { canRestore, restoreOriginal, trashBatch, trashProblem } from './trash.js';
import { sha1Hex } from './verify-original.js';
import { onApprovalChange } from '../approval.js';
import { state } from '../state.js';
import { switchView } from '../views.js';
import { formatBytes } from '../format.js';
import { formatLabel } from '../output-format.js';
import { zipNames } from '../report.js';
import { runWorkerTask } from '../worker-client.js';

const $ = id => document.getElementById(id);
const openBtn = $('replace-open-btn');
const statusEl = $('replace-status');
const progress = $('replace-progress');
const cancelBtn = $('replace-cancel-btn');
const totalsEl = $('replace-totals');
const rowsEl = $('replace-rows');
const listEl = $('replace-list');
const blockedEl = $('replace-blocked');
const blockedRows = $('replace-blocked-rows');
const exportBtn = $('replace-export-btn');
const removeAllBtn = $('replace-remove-all-btn');
const backupBtn = $('replace-backup-btn');
const journalExportBtn = $('replace-journal-export-btn');
const journalImportBtn = $('replace-journal-import-btn');
const journalFile = $('replace-journal-file');
const readinessEl = $('replace-readiness');
const startedEl = $('replace-started');
const startedRows = $('replace-started-rows');
const uploadBtn = $('replace-upload-btn');
const finishBtn = $('replace-finish-btn');
const trashBtn = $('replace-trash-btn');
const trashNote = $('replace-trash-note');
const doneEl = $('replace-done');
const trashDialog = $('trash-dialog');
const trashCheck = $('trash-dialog-check');
const trashStart = $('trash-dialog-start');
const dialog = $('upload-dialog');
const dialogCheck = $('upload-dialog-check');
const dialogStart = $('upload-dialog-start');

let all = []; // every record of this account
let jobs = []; // the ones no replacement has started for
let withFiles = new Set(); // IDs whose files are stored
let trash = null; // Immich's trash settings
let persistent = false;
let blocked = []; // from the last preparation, kept until the next one
let choice = null; // { kept, undecided } of the queue, or null from the gallery
let controller = null;
let returnTo = 'summary';
let uploading = false;
let toConfirm = []; // what the open dialog asks about
// A list of thousands of finished photos would slow the page down.
const MAX_DONE_ROWS = 200;

const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const photos = n => `${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}`;
const scope = () => scopeOf(immich.state());

// For the finish page (finish-ui.js), which runs its tasks through this page.
export const isBusy = () => !!controller;
export const say = text => { statusEl.textContent = text; };
export const reloadRecords = () => reload();
export async function openDetails(from) {
  openPage(from);
  if (controller) return;
  choice = null;
  blocked = [];
  statusEl.textContent = '';
  await reload();
}

export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const STATE_TEXT = {
  UPLOAD_INTENT: 'Upload started, outcome not known',
  NEEDS_RECONCILIATION: 'Outcome of the last request not known',
  UPLOADED: 'Uploaded, not checked yet',
  UPLOAD_VERIFIED: 'Uploaded and checked, Immich values not copied yet',
  MIGRATING: 'Copying the Immich values was interrupted',
  MIGRATED: 'Immich values copied, not checked yet',
  VERIFYING: 'Immich values copied, not checked yet',
  VERIFIED: 'Uploaded, values copied, and checked',
  TRASH_INTENT: 'Move to the trash started, outcome not known',
  TRASHED: 'Original in the trash, new photo not checked again yet',
  POSTCHECK_PASSED: 'Original in the trash, new photo checked',
  COMPLETE: 'Replaced, original in the trash',
  RESTORE_REQUIRED: 'Needs your decision',
  RESTORED: 'Original restored, both photos are in Immich',
  PAUSED: 'Uploaded, but not finished',
  FAILED_SAFE: 'Stopped',
};
const lastMessage = job => job.events.at(-1).message;
// Uploaded photos with something left to do or to check.
const finishable = () => all.filter(j => canFinish(j, immich.state()));
const trashable = () => all.filter(j => j.state === 'VERIFIED');
// Prepared photos that can go into an upload now.
const uploadable = () => jobs.filter(j => j.state === 'CANDIDATE_STAGED' && withFiles.has(j.id));

// --- Rendering ---------------------------------------------------------------

function renderTotals() {
  const t = manifestTotals(jobs);
  const pct = t.originalBytes ? (100 * t.savedBytes) / t.originalBytes : 0;
  const facts = [
    ['Prepared', photos(t.count)],
    ['Blocked', photos(blocked.length)],
    ...(choice ? [['Kept as they are', photos(choice.kept)], ['Not decided', photos(choice.undecided)]] : []),
    ['Originals', formatBytes(t.originalBytes)],
    ['New files', formatBytes(t.candidateBytes)],
    ['Saved after the trash is emptied', `${formatBytes(t.savedBytes)} (${pct.toFixed(1)}%)`],
  ];
  totalsEl.replaceChildren(...facts.flatMap(([term, value]) => [el('dt', term), el('dd', value)]));
}

function jobRow(job) {
  const tr = document.createElement('tr');
  const c = job.candidate;
  const name = el('th', job.source.name);
  name.scope = 'row';
  const problem = !withFiles.has(job.id) ? 'Files missing: prepare it again' : lastMessage(job);
  const change = c.kind !== 'compressed' ? 'Original picture' : c.mime === job.source.mime ? 'Compressed' : `Converted to ${formatLabel(c.mime)}`;
  const fields = c.metadataFields.map(f => `${f.label}: ${f.display}`);
  const remove = el('button', 'Remove', 'immich-secondary-btn');
  remove.type = 'button';
  remove.disabled = !!controller;
  remove.setAttribute('aria-label', `Remove ${job.source.name}`);
  remove.addEventListener('click', () => removeJobs([job.id]));
  const action = document.createElement('td');
  action.append(remove);
  tr.append(
    name,
    el('td', formatBytes(job.source.bytes)),
    el('td', formatBytes(c.bytes)),
    el('td', [c.score === null ? change : `${change}, score ${c.score.toFixed(1)}`, problem].filter(Boolean).join('. ')),
    el('td', fields.length ? fields.join('; ') : 'None'),
    el('td', restoreList(job.snapshot).join(', ') || 'Nothing'),
    action,
  );
  return tr;
}

const LEVEL_TEXT = { ok: 'Ready', warning: 'Warning', blocked: 'Blocked' };

function renderReadiness() {
  const info = immich.state();
  if (!info.connected) {
    readinessEl.replaceChildren();
    uploadBtn.disabled = true;
    return;
  }
  const list = readiness({ info, trash, persistent, jobs: uploadable(), unfinished: all.filter(isUnclear).length });
  uploadBtn.disabled = !!controller || list.some(r => r.level === 'blocked');
  readinessEl.replaceChildren(...list.map(({ level, text }) => {
    const li = el('li');
    li.dataset.level = level;
    li.append(el('strong', LEVEL_TEXT[level]), ` ${text}`);
    return li;
  }));
}

function renderTrash() {
  const list = trashable();
  const info = immich.state();
  const problem = info.connected ? trashProblem(info, trash) : null;
  trashBtn.hidden = list.length === 0;
  trashBtn.disabled = !!controller || !!problem;
  trashBtn.textContent = `Move ${list.length === 1 ? '1 original' : `${list.length.toLocaleString()} originals`} to the trash…`;
  trashNote.hidden = list.length === 0 || !problem;
  trashNote.textContent = problem ? `Originals cannot go to the trash yet. ${problem}` : '';
}

function startedRow(job) {
  const id = newAssetId(job);
  const li = el('li', [`${job.source.name}: ${STATE_TEXT[job.state] ?? job.state}`, lastMessage(job), id && `New asset ID ${id}. Original asset ID ${job.source.assetId}`].filter(Boolean).join('. '));
  const add = (text, fn) => {
    const button = el('button', text, 'immich-secondary-btn');
    button.type = 'button';
    button.disabled = !!controller;
    button.setAttribute('aria-label', `${text} ${job.source.name}`);
    button.addEventListener('click', fn);
    li.append(button);
  };
  if (canFinish(job, immich.state())) add(job.state === 'UPLOAD_VERIFIED' ? 'Copy values' : 'Check again', () => finish([job]));
  if (canRestore(job, immich.state())) add('Restore original', () => restore(job));
  if (['RESTORE_REQUIRED', 'FAILED_SAFE'].includes(job.state) && withFiles.has(job.id)) add('Save original', () => saveOriginal(job));
  if (isRemovable(job.state)) {
    add('Remove', () => {
      if (originalGone(job) && withFiles.has(job.id) && !confirm(`The original of ${job.source.name} is no longer in Immich. This removes the last copy the app has. Remove it?`)) return;
      removeJobs([job.id]);
    });
  }
  return li;
}

function render() {
  renderTotals();
  renderReadiness();
  const started = all.filter(j => !isUncommitted(j.state));
  const finished = started.filter(j => j.state === 'COMPLETE');
  const going = started.filter(j => j.state !== 'COMPLETE');
  startedEl.hidden = going.length === 0;
  startedRows.replaceChildren(...going.map(startedRow));
  renderTrash();
  returned.setBusy(!!controller);
  doneEl.hidden = finished.length === 0;
  if (finished.length) {
    const t = manifestTotals(finished);
    $('replace-done-title').textContent = `Replaced (${finished.length.toLocaleString()})`;
    $('replace-done-note').textContent = `${formatBytes(t.savedBytes)} saved once Immich has emptied these originals from its trash.${finished.length > MAX_DONE_ROWS ? ` The list shows the last ${MAX_DONE_ROWS}. The exported journal has all of them, and Immich can restore any photo from its trash page.` : ''}`;
    $('replace-done-rows').replaceChildren(...finished.slice(-MAX_DONE_ROWS).reverse().map(startedRow));
  }
  const open = finishable();
  finishBtn.hidden = open.length < 2;
  finishBtn.disabled = !!controller;
  finishBtn.textContent = `Finish ${photos(open.length)}`;
  const stored = jobs.some(j => withFiles.has(j.id));
  backupBtn.disabled = !!controller || !stored;
  journalExportBtn.disabled = !!controller || all.length === 0;
  journalImportBtn.disabled = !!controller || !immich.connected;
  rowsEl.replaceChildren(...jobs.map(jobRow));
  listEl.hidden = jobs.length === 0;
  blockedEl.hidden = blocked.length === 0;
  blockedRows.replaceChildren(...blocked.map(b => el('li', `${b.name}: ${b.blockers.join(' ')}`)));
  exportBtn.disabled = !!controller || !stored;
  removeAllBtn.disabled = !!controller || jobs.length === 0;
  document.dispatchEvent(new CustomEvent('replacechange', { detail: all }));
}

// Reads the account's prepared photos again. A disconnect during the read
// leaves the list empty.
async function reload() {
  const s = scope();
  let next = [];
  let files = new Set();
  try {
    if (s) {
      next = await stageStore.jobs(s);
      files = await stageStore.withFiles(next.map(j => j.id));
    }
  } catch (err) {
    statusEl.textContent = `The browser's storage could not be read: ${err?.message || err}`;
  }
  all = scope() ? next : [];
  jobs = all.filter(j => isUncommitted(j.state));
  withFiles = files;
  render();
}

// Read each time the page opens, because either can change at any time.
async function loadConditions() {
  trash = null;
  persistent = await isPersistent();
  try {
    trash = await immich.trashSettings();
  } catch (err) {
    if (err?.name === 'AbortError') return;
  }
  renderReadiness();
  renderTrash();
}

async function removeJobs(ids) {
  const s = scope();
  if (!s || controller) return;
  const removed = await stageStore.remove(ids, s);
  await reload();
  statusEl.textContent = `${photos(removed)} removed from this list. Nothing was changed in Immich.`;
  statusEl.focus();
}

// --- Entry points ------------------------------------------------------------

// Shown on the summary when a photo from the connected Immich account is
// approved.
export function renderReplaceButton() {
  openBtn.hidden = !scope() || replacementChoice(state.files).approved.length === 0;
}

function openPage(from) {
  returnTo = from;
  switchView('replace');
  $('replace-title').focus();
  loadConditions();
}

async function prepare() {
  const { approved, kept, undecided } = replacementChoice(state.files);
  choice = { kept, undecided };
  blocked = [];
  statusEl.textContent = '';
  await reload();
  // A photo already prepared with these exact bytes is not prepared again.
  const ready = new Map(all.map(j => [j.id, j]));
  const todo = approved.filter(f => {
    const job = ready.get(f.stagedJobId);
    return !job || job.state === 'BLOCKED' || !withFiles.has(job.id) || job.candidate.sha256 !== approvedBlob(f)?.sha256;
  });
  if (!todo.length) {
    statusEl.textContent = `${photos(jobs.length)} prepared. Nothing was changed in Immich.`;
    return;
  }

  // Firefox asks the user, so this does not hold up the preparation.
  requestPersistence().then(granted => {
    persistent = granted;
    renderReadiness();
  });
  const bytes = todo.reduce((n, f) => n + f.size + (approvedBlob(f)?.size ?? 0), 0);
  if (!(await hasRoomFor(bytes))) {
    statusEl.textContent = `The browser has no room for ${formatBytes(bytes)} of originals and new files. Prepare fewer photos at a time, or free some disk space.`;
    return;
  }

  controller = new AbortController();
  progress.hidden = false;
  cancelBtn.hidden = false;
  progress.max = todo.length;
  render();
  let end;
  try {
    const results = await withBatchLock(() => preparePhotos(todo, {
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        progress.value = done;
        statusEl.textContent = `Checking and storing photos: ${done.toLocaleString()} of ${total.toLocaleString()} done…`;
      },
    }));
    blocked = results.filter(r => !r.ok);
    const ok = results.length - blocked.length;
    end = `${photos(ok)} prepared${blocked.length ? `, ${blocked.length.toLocaleString()} blocked` : ''}. Nothing was changed in Immich.`;
  } catch (err) {
    end = err?.name === 'AbortError' ? 'Stopped. Photos already prepared stay in the list.' : `Preparing stopped: ${err?.message || err}`;
  } finally {
    controller = null;
    progress.hidden = true;
    cancelBtn.hidden = true;
  }
  await reload();
  statusEl.textContent = end;
}

openBtn.addEventListener('click', () => {
  openPage('summary');
  if (!controller) prepare(); // an upload may still be running
});

$('replace-back-btn').addEventListener('click', () => {
  // An upload goes on in the background. Preparing stops.
  if (!uploading) controller?.abort();
  switchView(returnTo);
});
cancelBtn.addEventListener('click', () => controller?.abort());
removeAllBtn.addEventListener('click', () => removeJobs(jobs.map(j => j.id)));

// --- Local export ------------------------------------------------------------

// Every file is checked against its record first, so a damaged copy is never
// handed out as a backup.
export async function zipStored(list, kind) {
  const names = zipNames(list.map(j => (kind === 'original' ? j.source.name : j.candidate.name)));
  const expected = j => (kind === 'original' ? j.source.sha1 : j.candidate.sha1);
  const files = [];
  for (const [i, job] of list.entries()) {
    const blob = await stageStore.blob(job.id, kind);
    if (!blob) throw new Error(`${job.source.name} is no longer in the browser's storage. Prepare it again.`);
    if ((await sha1Hex(blob)) !== expected(job)) throw new Error(`The stored copy of ${job.source.name} is damaged. Remove it and prepare it again.`);
    files.push({ name: names[i], blob });
  }
  return runWorkerTask('generate_zip', { files });
}

async function downloadZip(button, kind, fileName, what) {
  const list = jobs.filter(j => withFiles.has(j.id));
  button.disabled = true;
  statusEl.textContent = 'Making the ZIP…';
  try {
    saveBlob(await zipStored(list, kind), fileName);
    statusEl.textContent = `The ZIP with ${what} was handed to the browser as a download.`;
    return list;
  } catch (err) {
    statusEl.textContent = `The ZIP could not be made: ${err?.message || err}`;
    return [];
  } finally {
    button.disabled = !!controller || list.length === 0;
  }
}

// --- Upload --------------------------------------------------------------------

uploadBtn.addEventListener('click', () => {
  toConfirm = uploadable();
  const t = manifestTotals(toConfirm);
  $('upload-dialog-summary').textContent = `${photos(t.count)}, ${formatBytes(t.candidateBytes)}, to ${immich.state().server} as ${immich.state().account.email}.`;
  dialogCheck.checked = false;
  dialogStart.disabled = true;
  dialogStart.textContent = `Upload ${photos(t.count)}`;
  dialog.showModal();
});
dialogCheck.addEventListener('change', () => { dialogStart.disabled = !dialogCheck.checked; });
$('upload-dialog-cancel').addEventListener('click', () => dialog.close());

// The screen stays on while photos go up. Not every browser can do this.
async function keepAwake() {
  try {
    return await navigator.wakeLock?.request('screen');
  } catch {
    return null;
  }
}
window.addEventListener('beforeunload', e => {
  if (uploading) e.preventDefault();
});

// Runs fn as the one task of this page that sends something to Immich.
export async function runTask(fn) {
  controller = new AbortController();
  uploading = true;
  render();
  const awake = await keepAwake();
  try {
    return await withBatchLock(() => fn(controller.signal));
  } finally {
    awake?.release().catch(() => {});
    uploading = false;
    controller = null;
    progress.hidden = true;
    cancelBtn.hidden = true;
  }
}

dialogStart.addEventListener('click', async () => {
  if (!dialogCheck.checked || controller) return;
  dialog.close();
  const confirmed = toConfirm.map(j => ({ id: j.id, sha256: j.candidate.sha256, assetId: j.source.assetId }));
  saveJournal();
  progress.hidden = false;
  progress.value = 0;
  progress.max = confirmed.length;
  cancelBtn.hidden = false;
  statusEl.focus();
  let end;
  try {
    const results = await runTask(signal => uploadBatch(confirmed, {
      signal,
      onProgress: ({ done, total }) => {
        progress.value = done;
        statusEl.textContent = `Uploading, copying and checking: ${done.toLocaleString()} of ${total.toLocaleString()} done…`;
      },
    }));
    const ok = results.filter(r => r.ok).length;
    const rest = confirmed.length - ok;
    end = `${photos(ok)} uploaded and checked.${rest ? ` ${rest.toLocaleString()} not finished.` : ''}`;
    const last = results.at(-1);
    if (last?.stop) end += ` The upload stopped: ${last.message}`;
    end += ' The originals were not changed.';
  } catch (err) {
    end = `The upload did not start: ${err?.message || err}`;
  }
  await reload();
  // Back to the result, in case the user scrolled down during the upload.
  statusEl.textContent = end;
  statusEl.focus();
});

// Goes on with photos that are uploaded and not finished.
async function finish(list) {
  if (controller || !list.length) return;
  progress.hidden = false;
  progress.value = 0;
  progress.max = list.length;
  cancelBtn.hidden = false;
  let end;
  try {
    const results = await runTask(signal => finishBatch(list, {
      signal,
      onProgress: ({ done, total }) => {
        progress.value = done;
        statusEl.textContent = total === 1 ? `Checking ${list[0].source.name}…` : `Copying and checking: ${done.toLocaleString()} of ${total.toLocaleString()} done…`;
      },
    }));
    if (list.length === 1) end = `${list[0].source.name}: ${results[0]?.message ?? 'Stopped.'}`;
    else {
      const ok = results.filter(r => r.ok).length;
      end = `${photos(ok)} finished. ${(list.length - ok).toLocaleString()} not finished.`;
      if (results.at(-1)?.stop) end += ` It stopped: ${results.at(-1).message}`;
    }
  } catch (err) {
    end = `The check did not start: ${err?.message || err}`;
  }
  await reload();
  statusEl.textContent = end;
  statusEl.focus();
}
finishBtn.addEventListener('click', () => finish(finishable()));

// --- Trash and restore -----------------------------------------------------------

trashBtn.addEventListener('click', () => {
  toConfirm = trashable();
  const t = manifestTotals(toConfirm);
  $('trash-dialog-summary').textContent = `${photos(t.count)} in ${immich.state().server} as ${immich.state().account.email}. This saves ${formatBytes(t.savedBytes)} once Immich empties them from its trash.`;
  $('trash-dialog-days').textContent = `Immich keeps them in the trash for ${trash.days} ${trash.days === 1 ? 'day' : 'days'} and then deletes them for good. Until then you can restore them here or in Immich.`;
  const without = toConfirm.filter(j => !j.backupOfferedAt).length;
  $('trash-dialog-backup').hidden = without === 0;
  $('trash-dialog-backup').textContent = `${without.toLocaleString()} of these originals ${without === 1 ? 'has' : 'have'} not been downloaded as a ZIP. The copy in this browser is removed as well, so afterwards the trash holds the only one.`;
  $('trash-dialog-names').replaceChildren(...toConfirm.map(j => el('li', `${j.source.name} (${formatBytes(j.source.bytes)} to ${formatBytes(j.candidate.bytes)})`)));
  trashCheck.checked = false;
  trashStart.disabled = true;
  trashStart.textContent = `Move ${t.count === 1 ? '1 original' : `${t.count.toLocaleString()} originals`}`;
  trashDialog.showModal();
});
trashCheck.addEventListener('change', () => { trashStart.disabled = !trashCheck.checked; });
$('trash-dialog-cancel').addEventListener('click', () => trashDialog.close());

trashStart.addEventListener('click', async () => {
  if (!trashCheck.checked || controller) return;
  trashDialog.close();
  const confirmed = toConfirm.map(j => ({ id: j.id, assetId: j.source.assetId }));
  saveJournal();
  progress.hidden = false;
  progress.value = 0;
  progress.max = confirmed.length;
  cancelBtn.hidden = false;
  statusEl.focus();
  let end;
  try {
    const results = await runTask(signal => trashBatch(confirmed, {
      signal,
      onProgress: ({ done, total }) => {
        progress.value = done;
        statusEl.textContent = `Moving originals to the trash and checking the new photos: ${done.toLocaleString()} of ${total.toLocaleString()} done…`;
      },
    }));
    const ok = results.filter(r => r.ok && r.job?.state === 'COMPLETE').length;
    end = `${photos(ok)} replaced. ${ok === 1 ? 'The original is' : 'The originals are'} in the Immich trash.`;
    if (!ok) end = 'No photo replaced.';
    if (ok < confirmed.length) end += ` ${(confirmed.length - ok).toLocaleString()} not finished.`;
    const last = results.at(-1);
    if (last?.stop) end += ` It stopped: ${last.message}`;
  } catch (err) {
    end = `The move to the trash did not start: ${err?.message || err}`;
  }
  await reload();
  statusEl.textContent = end;
  statusEl.focus();
});

const returned = initReturned({
  run: fn => {
    $('returned-progress').hidden = false;
    $('returned-progress').value = 0;
    $('returned-stop-btn').hidden = false;
    return runTask(fn).finally(() => {
      $('returned-progress').hidden = true;
      $('returned-stop-btn').hidden = true;
      return reload();
    });
  },
  say: text => { $('returned-status').textContent = text; },
  progress: (done, total) => {
    $('returned-progress').max = total;
    $('returned-progress').value = done;
  },
  focusStatus: () => $('returned-status').focus(),
});

$('gallery-returned-btn').addEventListener('click', () => $('returned-page').showModal());
$('returned-close-btn').addEventListener('click', () => $('returned-page').close());
$('returned-stop-btn').addEventListener('click', () => controller?.abort());
// Only this dialog's own task runs while it is open.
$('returned-page').addEventListener('close', () => {
  if (!$('returned-stop-btn').hidden) controller?.abort();
});

async function restore(job) {
  if (controller) return;
  let end;
  try {
    end = (await runTask(signal => {
      statusEl.textContent = `Restoring ${job.source.name}…`;
      return restoreOriginal(job, { signal });
    })).message;
  } catch (err) {
    end = `The restore did not start: ${err?.message || err}`;
  }
  await reload();
  statusEl.textContent = `${job.source.name}: ${end}`;
  statusEl.focus();
}

export async function saveOriginal(job) {
  const blob = await stageStore.blob(job.id, 'original');
  if (blob && (await sha1Hex(blob)) === job.source.sha1) {
    saveBlob(blob, job.source.name);
    statusEl.textContent = `${job.source.name} was handed to the browser as a download.`;
  } else {
    statusEl.textContent = `The stored copy of ${job.source.name} is missing or damaged.`;
  }
  return statusEl.textContent;
}

const today = () => new Date().toISOString().slice(0, 10);

exportBtn.addEventListener('click', () => downloadZip(exportBtn, 'candidate', 'immich-new-files.zip', 'the new files'));

// The browser does not say whether a download was saved, so the record holds
// only that it was offered.
backupBtn.addEventListener('click', async () => {
  const s = scope();
  const list = await downloadZip(backupBtn, 'original', `immich-originals-${today()}.zip`, 'the originals');
  const at = new Date().toISOString();
  try {
    for (const job of list) await stageStore.update(job.id, s, j => ({ ...j, backupOfferedAt: at }));
  } catch (err) {
    statusEl.textContent = `The ZIP was made, but the journal could not record it: ${err?.message || err}`;
  }
  if (list.length) await reload();
});

// --- Journal -----------------------------------------------------------------

function saveJournal() {
  saveBlob(new Blob([exportJournal(all)], { type: 'application/json' }), `immich-journal-${today()}.json`);
}
journalExportBtn.addEventListener('click', () => {
  saveJournal();
  statusEl.textContent = 'The journal was handed to the browser as a download. It holds file names, dates and locations, but no photos and no API key.';
});

journalImportBtn.addEventListener('click', () => journalFile.click());
journalFile.addEventListener('change', async () => {
  const file = journalFile.files[0];
  journalFile.value = '';
  const s = scope();
  if (!file || !s) return;
  try {
    if (file.size > MAX_JOURNAL_BYTES) throw new Error('This file is too large to be a journal.');
    const { jobs: records, otherAccounts } = await readJournal(await file.text(), s);
    const taken = await withBatchLock(() => stageStore.merge(records, s, shouldImport));
    await reload();
    const parts = [`${taken} ${taken === 1 ? 'record' : 'records'} imported.`];
    if (records.length > taken) parts.push(`${records.length - taken} already here.`);
    if (otherAccounts) parts.push(`${otherAccounts} left out: they belong to another account or server.`);
    statusEl.textContent = parts.join(' ');
  } catch (err) {
    statusEl.textContent = `The journal was not imported. ${err?.message || err}`;
  }
});

// --- Approval and connection -------------------------------------------------

// The prepared file is the one the user approved. When that approval ends,
// so does the preparation.
onApprovalChange(async fileItem => {
  const s = scope();
  const id = fileItem.stagedJobId;
  if (!id || !s) return;
  const sha256 = approvedBlob(fileItem)?.sha256;
  try {
    const job = (await stageStore.jobs(s)).find(j => j.id === id);
    if (!job || job.candidate.sha256 === sha256) return;
    await stageStore.remove([id], s);
    fileItem.stagedJobId = null;
    await reload();
  } catch (err) {
    console.error('Could not drop a prepared photo: ', err);
  }
});

immich.onChange(s => {
  renderReplaceButton();
  returned.clear();
  if (s.connected) {
    reload();
    return;
  }
  controller?.abort();
  for (const d of [dialog, trashDialog]) if (d.open) d.close();
  all = [];
  jobs = [];
  withFiles = new Set();
  trash = null;
  blocked = [];
  statusEl.textContent = '';
  render();
  if (state.currentView === 'replace' || (state.currentView === 'summary' && !state.files.length)) switchView(state.files.length ? 'summary' : 'upload');
});
