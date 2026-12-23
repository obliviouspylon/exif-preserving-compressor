// The finish page and the tray: one button that replaces the approved photos
// in Immich, its progress, and what came out. The steps are in replace-run.js.
// Manual control over each step stays on the details page (replace-ui.js).
import { immich } from './client.js';
import { stageStore } from './stage-store.js';
import { requestPersistence } from './browser-guards.js';
import { isUnclear, isUnfinished } from './journal.js';
import { COPY_PERMISSIONS, UPLOAD_PERMISSIONS, approvedBlob, missingPermissions, replacementChoice, scopeOf } from './replace-plan.js';
import { itemFor, itemForJob, replaceItems } from './replace-run.js';
import { isBusy, openDetails, reloadRecords, runTask, say } from './replace-ui.js';
import { restoreOriginal, trashProblem } from './trash.js';
import { openConnection, openLibrary } from './connection-ui.js';
import { removeFiles } from '../upload.js';
import { state } from '../state.js';
import { switchView } from '../views.js';
import { formatBytes } from '../format.js';

const $ = id => document.getElementById(id);
const MAX_THUMBS = 8;
const RETRY_MS = 2 * 60 * 1000;

const readyCard = $('ready-card');
const replaceBtn = $('replace-now-btn');
const zipBtn = $('download-zip-btn');
const problemEl = $('ready-problem');
const connectBtn = $('ready-connect-btn');
const runCard = $('run-card');
const runProgress = $('run-progress');
const tray = $('replace-tray');
const trayText = $('replace-tray-text');
const trayProgress = $('replace-tray-progress');
const trayBtn = $('replace-tray-btn');
const trayClose = $('replace-tray-close');
const dialog = $('run-dialog');

const count = (n, one = 'photo') => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;
const put = (node, text) => { if (node.textContent !== text) node.textContent = text; };

// The replacement shown on the page: { items, active, value, stopped, saved,
// note }. It is kept until the user starts another one.
let run = null;
let earlier = []; // records of earlier runs with something left to do
let asked = []; // what the open dialog asks about
let seen = true; // whether the user saw how the run ended
let hidden = false; // the tray's note about earlier photos was closed
let problem = '';
let days = 30; // how long Immich keeps its trash

const having = status => (run?.items ?? []).filter(i => i.status === status);
const inRun = f => run?.items.some(i => i.fileItem === f && !['kept', 'queued'].includes(i.status));
const approvedNow = () => (immich.connected ? replacementChoice(state.files).approved.filter(f => !f.replaced && !inRun(f)) : []);

// --- What stands in the way ----------------------------------------------------

// One sentence, or null.
async function whatIsInTheWay() {
  const info = immich.state();
  if (!info.connected) return 'Connect to Immich first.';
  if (info.mode !== 'replace') return 'You are connected read only. Connect again and choose "Replace originals".';
  const missing = missingPermissions(info.permissions, [...UPLOAD_PERMISSIONS, ...COPY_PERMISSIONS]);
  if (missing.length) return `The API key also needs: ${missing.join(', ')}.`;
  let trash = null;
  try {
    trash = await immich.trashSettings();
  } catch (err) {
    if (err?.name === 'AbortError') return 'The connection to Immich ended.';
  }
  const why = trashProblem(info, trash);
  if (!why) days = trash.days;
  return why;
}

// --- Asking and running ----------------------------------------------------------

async function ask(items) {
  if (isBusy() || !items.length) return;
  problem = '';
  const why = await whatIsInTheWay();
  if (why) {
    problem = why;
    if (state.currentView !== 'summary') switchView('summary');
    renderFinish();
    problemEl.focus();
    return;
  }
  asked = items;
  const info = immich.state();
  const finishing = items.every(i => !i.fileItem);
  put($('run-dialog-title'), finishing ? `Finish replacing ${count(items.length)}?` : `Replace ${count(items.length)} in Immich?`);
  put($('run-dialog-text'), `The originals go to the Immich trash. You can restore them for ${count(days, 'day')}.`);
  put($('run-dialog-account'), `Immich: ${info.server}, as ${info.account.email}.`);
  $('run-dialog-version').hidden = info.versionStatus === 'tested';
  put($('run-dialog-version'), `Immich ${info.version} is not a tested version. Try a few photos first.`);
  put($('run-dialog-start'), finishing ? `Finish ${count(items.length)}` : `Replace ${count(items.length)}`);
  dialog.querySelector('details').open = false;
  dialog.showModal();
}

$('run-dialog-cancel').addEventListener('click', () => dialog.close());
$('run-dialog-start').addEventListener('click', () => {
  dialog.close();
  // Firefox asks the user, so this does not hold up the run.
  requestPersistence();
  const items = asked;
  // Photos of the last run that wait for Immich stay part of this one.
  const left = having('waiting').filter(w => !items.some(i => i.jobId === w.jobId));
  run = { items: [...left, ...items], active: false, value: 0, stopped: null, note: '' };
  switchView('summary');
  $('run-title').focus();
  start(items);
});

// quiet: a later try for photos Immich was not ready for.
async function start(items, { quiet = false } = {}) {
  const mine = run;
  mine.active = !quiet;
  mine.stopped = null;
  mine.note = '';
  mine.value = 0;
  mine.todo = items.length;
  seen = quiet ? seen : false;
  for (const i of items) if (!quiet) i.status = 'queued';
  renderFinish();
  let stopped;
  try {
    ({ stopped } = await runTask(signal => replaceItems(items, {
      signal,
      onUpdate: ({ index, part }) => {
        mine.value = index + part;
        say(`Replacing photos: ${having('done').length} of ${mine.items.length} done…`);
        renderFinish();
      },
    })));
  } catch (err) {
    stopped = err?.message || String(err);
  }
  for (const i of mine.items) if (i.status === 'done' && i.fileItem) i.fileItem.replaced = true;
  mine.active = false;
  if (!quiet) mine.stopped = stopped;
  if (state.currentView === 'summary') seen = true;
  await reloadRecords();
  document.dispatchEvent(new Event('librarychange'));
  if (run !== mine) return;
  say(headline());
  renderFinish();
  if (!quiet && state.currentView === 'summary') $('run-title').focus();
}

// Immich reads new photos in its own time.
setInterval(() => {
  const waiting = having('waiting');
  if (waiting.length && !isBusy() && immich.connected && !dialog.open) start(waiting, { quiet: true });
}, RETRY_MS);

// --- The page ----------------------------------------------------------------------

function headline() {
  const done = having('done').length;
  const all = run.items.length;
  if (run.active) return 'Replacing photos';
  return done === all ? `${count(done)} replaced` : `${done.toLocaleString()} of ${count(all)} replaced`;
}

function renderRun() {
  runCard.hidden = !run;
  if (!run) return;
  const done = having('done');
  const waiting = having('waiting').length;
  const rest = [...having('queued'), ...having('kept'), ...having('attention')];
  put($('run-title'), headline());
  runProgress.hidden = !run.active;
  runProgress.max = run.todo ?? 1;
  runProgress.value = run.value;

  const parts = [];
  if (run.active) parts.push(`${done.length.toLocaleString()} of ${run.items.length.toLocaleString()} done. Keep this tab open.`);
  else {
    const saved = done.reduce((n, i) => n + (i.fileItem && i.blob ? i.fileItem.size - i.blob.size : 0), 0);
    if (saved > 0) parts.push(`${formatBytes(saved)} is freed when Immich empties its trash.`);
    if (waiting) parts.push(`${count(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for Immich to read the new ${waiting === 1 ? 'file' : 'files'}. The app goes on by itself while it is open.`);
    if (run.stopped) parts.push(`It stopped early: ${run.stopped}`);
    if (run.note) parts.push(run.note);
  }
  put($('run-text'), parts.join(' '));

  const shown = run.active ? [] : rest.filter(i => i.message);
  $('run-problems').hidden = shown.length === 0;
  $('run-problems').replaceChildren(...shown.map(i => {
    const li = document.createElement('li');
    li.textContent = `${i.name}: ${i.message}${i.status === 'kept' ? ' The original was not changed.' : ''}`;
    return li;
  }));

  const idle = !run.active;
  $('run-stop-btn').hidden = idle;
  $('run-more-btn').hidden = !idle;
  // What the checks turned down would be turned down again.
  $('run-retry-btn').hidden = !idle || (!having('queued').length && !having('attention').length && !(run.stopped && rest.length));
  $('run-restore-btn').hidden = !idle || done.length === 0;
  $('run-restore-btn').textContent = done.length === 1 ? 'Restore the original' : `Restore ${done.length.toLocaleString()} originals`;
  $('run-details-btn').hidden = !idle;
  for (const id of ['run-retry-btn', 'run-restore-btn']) $(id).disabled = isBusy();
}

function renderReady() {
  const files = state.files.filter(f => !f.replaced && !inRun(f));
  const approved = files.filter(f => approvedBlob(f));
  const forImmich = approvedNow();
  readyCard.hidden = files.length === 0 || !!run?.active || (!!run && approved.length === having('kept').length + having('queued').length);
  const before = approved.reduce((n, f) => n + f.size, 0);
  const saved = before - approved.reduce((n, f) => n + approvedBlob(f).size, 0);
  put($('ready-title'), approved.length ? `${count(approved.length)} ready` : 'No photos changed');
  const parts = [];
  if (saved > 0) parts.push(`Saves ${formatBytes(saved)} (${Math.round((100 * saved) / before)}%).`);
  const kept = files.length - approved.length;
  if (kept) parts.push(`${count(kept)} ${kept === 1 ? 'stays as it is' : 'stay as they are'}.`);
  const local = approved.filter(f => f.source?.kind !== 'immich').length;
  if (forImmich.length && local) parts.push(`${count(local)} did not come from Immich and can only be downloaded.`);
  put($('ready-text'), parts.join(' '));

  const thumbs = approved.slice(0, MAX_THUMBS).map(f => {
    const img = document.createElement('img');
    img.src = f.thumbnail || f.originalUrl;
    img.alt = f.name;
    img.title = f.name;
    return img;
  });
  if (approved.length > MAX_THUMBS) {
    const more = document.createElement('span');
    more.textContent = `+${(approved.length - MAX_THUMBS).toLocaleString()}`;
    thumbs.push(more);
  }
  $('ready-thumbs').replaceChildren(...thumbs);

  replaceBtn.hidden = forImmich.length === 0;
  replaceBtn.disabled = isBusy();
  // One main button: the download, unless the photos can go to Immich.
  zipBtn.className = replaceBtn.hidden ? 'action-btn-large' : 'nav-btn';
  problemEl.hidden = !problem;
  put(problemEl, problem);
  connectBtn.hidden = !problem || immich.state().mode === 'replace';
}

function renderTray() {
  const view = state.currentView;
  const active = !!run?.active;
  const waiting = having('waiting').length;
  let text = '';
  let action = '';
  const elsewhere = view !== 'summary';
  if (!immich.connected) text = '';
  else if (elsewhere && active) [text, action] = [`Replacing photos: ${having('done').length.toLocaleString()} of ${run.items.length.toLocaleString()} done`, 'Show'];
  else if (elsewhere && run && !seen) [text, action] = [headline(), 'Show'];
  else if (elsewhere && waiting) [text, action] = [`${count(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for Immich`, 'Show'];
  else if (earlier.length && !hidden && !active && !isBusy() && view !== 'replace') [text, action] = [`${count(earlier.length)} from earlier ${earlier.length === 1 ? 'is' : 'are'} not finished`, 'Finish'];
  tray.hidden = !text;
  put(trayText, text);
  put(trayBtn, action);
  trayProgress.hidden = !active;
  trayProgress.max = run?.todo ?? 1;
  trayProgress.value = run?.value ?? 0;
  trayClose.hidden = action !== 'Finish';
}

export function renderFinish() {
  renderRun();
  renderReady();
  renderTray();
}

// --- Buttons -------------------------------------------------------------------------

replaceBtn.addEventListener('click', () => {
  if (earlier.some(isUnclear)) {
    problem = 'Photos from earlier are not finished. Finish them first.';
    renderFinish();
    hidden = false;
    renderTray();
    problemEl.focus();
    return;
  }
  ask(approvedNow().map(itemFor));
});
connectBtn.addEventListener('click', openConnection);
$('run-stop-btn').addEventListener('click', () => $('replace-cancel-btn').click());
$('run-retry-btn').addEventListener('click', () => {
  if (isBusy()) return;
  // The files are the ones the user confirmed. A changed one is left out.
  start(run.items.filter(i => !['done', 'waiting', 'restored'].includes(i.status)));
});
$('run-details-btn').addEventListener('click', () => openDetails('summary'));
$('run-more-btn').addEventListener('click', () => {
  // Photos that are done leave the compressor, the others stay.
  removeFiles(f => f.source?.kind === 'immich' && (f.replaced || f.decision === 'accepted_original'));
  if (run && run.items.every(i => ['done', 'restored'].includes(i.status))) run = null;
  openLibrary();
});

$('run-restore-btn').addEventListener('click', async () => {
  if (isBusy()) return;
  const mine = run;
  const items = having('done');
  let ok = 0;
  let last = '';
  try {
    await runTask(async signal => {
      const jobs = new Map((await stageStore.jobs(scopeOf(immich.state()))).map(j => [j.id, j]));
      for (const item of items) {
        if (signal.aborted) break;
        put($('run-text'), `Restoring originals: ${ok} of ${items.length} done…`);
        const r = await restoreOriginal(jobs.get(item.jobId), { signal });
        if (r.ok) {
          ok++;
          item.status = 'restored';
        } else last = `${item.name}: ${r.message}`;
      }
    });
  } catch (err) {
    last = err?.message || String(err);
  }
  await reloadRecords();
  document.dispatchEvent(new Event('librarychange'));
  if (run !== mine) return;
  mine.note = `${count(ok, 'original')} restored. The compressed ${ok === 1 ? 'photo is' : 'photos are'} still in Immich too.${last ? ` ${last}` : ''}`;
  renderFinish();
  $('run-title').focus();
});

trayBtn.addEventListener('click', () => {
  if (trayBtn.textContent === 'Finish') {
    ask(earlier.map(itemForJob));
    return;
  }
  switchView('summary');
  $('run-title').focus();
});
trayClose.addEventListener('click', () => {
  hidden = true;
  renderFinish();
});

// Whether the details are open from the start is the user's choice.
const details = $('summary-details');
const always = $('summary-details-always');
try {
  always.checked = localStorage.getItem('summary.details') === 'open';
} catch { /* storage is blocked */ }
details.open = always.checked;
always.addEventListener('change', () => {
  try {
    if (always.checked) localStorage.setItem('summary.details', 'open');
    else localStorage.removeItem('summary.details');
  } catch { /* storage is blocked */ }
});

document.addEventListener('viewchange', () => {
  if (state.currentView === 'summary') seen = true;
  else problem = '';
  renderFinish();
});
// The records were read again: a new connection, or the end of a task.
document.addEventListener('replacechange', e => {
  const mine = new Set((run?.items ?? []).map(i => i.jobId));
  earlier = e.detail.filter(j => !mine.has(j.id) && (isUnfinished(j) || j.state === 'VERIFIED' || j.state === 'UPLOAD_VERIFIED'));
  renderFinish();
});
immich.onChange(s => {
  problem = '';
  if (!s.connected) {
    run = null;
    earlier = [];
    hidden = false;
    if (dialog.open) dialog.close();
  }
  renderFinish();
});
