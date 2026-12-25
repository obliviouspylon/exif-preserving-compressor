// The finish page and the tray: one button that replaces the approved photos
// in Immich, its progress, and what came out. The steps are in replace-run.js.
// Manual control over each step stays on the details page (replace-ui.js).
import { immich } from './client.js';
import { requestPersistence } from './browser-guards.js';
import { isUnclear, isUnfinished } from './journal.js';
import { COPY_PERMISSIONS, UPLOAD_PERMISSIONS, approvedBlob, missingPermissions, replacementChoice, replacementType } from './replace-plan.js';
import { formatLabel } from '../output-format.js';
import { MAX_WORKERS, itemFor, itemForJob, replaceItems } from './replace-run.js';
import { onEnd, onFinish, showThumb } from './history-ui.js';
import { isBusy, reloadRecords, runTask, say } from './replace-ui.js';
import { trashProblem } from './trash.js';
import { openConnection, openLibrary } from './connection-ui.js';
import { removeFiles } from '../upload.js';
import { state } from '../state.js';
import { switchView } from '../views.js';
import { renderWizardItem } from '../wizard.js';
import { renderFilmstrip } from '../filmstrip.js';
import { formatBytes } from '../format.js';

const $ = id => document.getElementById(id);
const MAX_THUMBS = 8;
const EARLIER_FIRST = 'Photos from earlier are not finished. Finish them first.';
const RETRY_MS = 2 * 60 * 1000;

const readyCard = $('ready-card');
const replaceBtn = $('replace-now-btn');
const zipBtn = $('download-zip-btn');
const problemEl = $('ready-problem');
const finishBtn = $('ready-finish-btn');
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

// The replacement shown on the page: { items, active, value, todo, stopped }. It is kept until the user starts another one.
let run = null;
let earlier = []; // records of earlier runs with something left to do
let asked = []; // what the open dialog asks about
let seen = true; // whether the user saw how the run ended
let hidden = false; // the tray's note about earlier photos was closed
let problem = '';
let days = 30; // how long Immich keeps its trash

// How many photos are replaced at the same time. The browser remembers it.
const WORKERS_KEY = 'replace.workers';
const workersSelect = $('run-dialog-workers');
{
  const saved = Number(localStorage.getItem(WORKERS_KEY));
  workersSelect.value = String(Number.isInteger(saved) && saved >= 1 && saved <= MAX_WORKERS ? saved : 2);
}
workersSelect.addEventListener('change', () => localStorage.setItem(WORKERS_KEY, workersSelect.value));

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
    if (!readyCard.hidden) problemEl.focus();
    else {
      // No photo is in the compressor, so only the list is on the page.
      $('history-card').open = true;
      $('history-status').textContent = why;
      $('history-status').focus();
    }
    return;
  }
  asked = items;
  const info = immich.state();
  const finishing = items.every(i => !i.fileItem);
  put($('run-dialog-title'), finishing ? `Finish replacing ${count(items.length)}?` : `Replace ${count(items.length)} in Immich?`);
  put($('run-dialog-text'), `The originals go to the Immich trash. You can restore them for ${count(days, 'day')}.`);
  put($('run-dialog-account'), `Immich: ${info.server}, as ${info.account.email}.`);
  const converted = items.map(i => i.fileItem).filter(f => f && replacementType(f) !== f.type);
  $('run-dialog-format').hidden = !converted.length;
  put($('run-dialog-format'), converted.length ? `${count(converted.length)} will change from PNG to ${[...new Set(converted.map(f => formatLabel(replacementType(f))))].join(' or ')}. The file names get the new extension.` : '');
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
  run = { items: [...left, ...items], active: false, value: 0, stopped: null };
  switchView('summary');
  $('run-title').focus();
  start(items);
});

// quiet: a later try for photos Immich was not ready for.
async function start(items, { quiet = false } = {}) {
  const mine = run;
  mine.active = !quiet;
  mine.stopped = null;
  mine.value = 0;
  mine.todo = items.length;
  seen = quiet ? seen : false;
  for (const i of items) if (!quiet) i.status = 'queued';
  renderFinish();
  let stopped;
  try {
    ({ stopped } = await runTask(signal => replaceItems(items, {
      signal,
      workers: Number(workersSelect.value),
      onUpdate: ({ part, value }) => {
        mine.value = value;
        say(`Replacing photos: ${having('done').length} of ${mine.items.length} done…`);
        renderFinish();
        // The photo moves to the list below.
        if (part === 1) reloadRecords();
      },
    })));
  } catch (err) {
    stopped = err?.message || String(err);
  }
  for (const i of mine.items) {
    if (!i.fileItem) continue;
    if (i.status === 'done') i.fileItem.replaced = true;
    // A decision changed since then is about another file.
    i.fileItem.rejected = !!i.rejected && approvedBlob(i.fileItem) === i.blob;
  }
  mine.active = false;
  if (!quiet) mine.stopped = stopped;
  if (state.currentView === 'summary') seen = true;
  else dropHandled();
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

  renderNow(run.active ? having('working') : []);

  const parts = [];
  if (run.active) parts.push(`${done.length.toLocaleString()} of ${run.items.length.toLocaleString()} done. Keep this tab open.`);
  else {
    const saved = done.reduce((n, i) => n + (i.fileItem && i.blob ? i.fileItem.size - i.blob.size : 0), 0);
    if (saved > 0) parts.push(`${formatBytes(saved)} is freed when Immich empties its trash.`);
    if (waiting) parts.push(`${count(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for Immich to read the new ${waiting === 1 ? 'file' : 'files'}. The app goes on by itself while it is open.`);
    const rejected = run.items.filter(i => i.rejected).length;
    if (rejected) parts.push(`${count(rejected)} cannot be replaced and ${rejected === 1 ? 'leaves' : 'leave'} the compressor.`);
    if (run.stopped) parts.push(`It stopped early: ${run.stopped}`);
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
  $('run-retry-btn').disabled = isBusy();
}

// The photos under way: picture, name and step of each. A row stays the same
// element while its photo is worked on, so the pictures do not flicker.
const nowRows = new Map(); // item to { row, step }
function nowRow(item) {
  const row = document.createElement('li');
  row.className = 'run-now';
  const img = document.createElement('img');
  img.alt = '';
  const f = item.fileItem;
  const assetId = item.assetId ?? f?.source?.assetId;
  if (f) {
    // The photo may have left the compressor, and its picture with it.
    img.addEventListener('error', () => showThumb(img, assetId), { once: true });
    img.src = f.thumbnail || f.originalUrl;
  } else showThumb(img, assetId);
  const text = document.createElement('div');
  const name = document.createElement('div');
  name.className = 'run-now-name';
  name.textContent = item.name;
  const step = document.createElement('div');
  step.className = 'run-now-step muted';
  text.append(name, step);
  row.append(img, text);
  return { row, step };
}
function renderNow(items) {
  const list = $('run-now');
  list.hidden = !items.length;
  for (const [item, { row }] of nowRows) {
    if (items.includes(item)) continue;
    row.remove();
    nowRows.delete(item);
  }
  for (const item of items) {
    if (!nowRows.has(item)) {
      nowRows.set(item, nowRow(item));
      list.append(nowRows.get(item).row);
    }
    put(nowRows.get(item).step, item.doing ?? '');
  }
}

function renderReady() {
  const files = state.files.filter(f => !f.replaced && !inRun(f));
  const approved = files.filter(f => approvedBlob(f));
  const forImmich = approvedNow();
  readyCard.hidden = files.length === 0 || !!run?.active || (!!run && approved.length > 0 && approved.every(f => run.items.some(i => i.fileItem === f)));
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

  // Earlier photos come first, so their button takes its place.
  replaceBtn.hidden = forImmich.length === 0 || (problem === EARLIER_FIRST && earlier.length > 0);
  replaceBtn.disabled = isBusy();
  // One main button: the download, unless the photos can go to Immich.
  zipBtn.className = forImmich.length === 0 ? 'action-btn-large' : 'nav-btn';
  problemEl.hidden = !problem;
  put(problemEl, problem);
  finishBtn.hidden = problem !== EARLIER_FIRST || !earlier.length;
  finishBtn.disabled = isBusy();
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
  tray.classList.toggle('is-open-work', action === 'Finish');
}

export function renderFinish() {
  renderRun();
  renderReady();
  renderTray();
  // Opened from the library, the page has only the list of replaced photos.
  $('history-only').hidden = !!run || !readyCard.hidden;
  $('summary-details').hidden = state.files.length === 0;
}

// --- Buttons -------------------------------------------------------------------------

replaceBtn.addEventListener('click', () => {
  if (earlier.some(isUnclear)) {
    problem = EARLIER_FIRST;
    renderFinish();
    hidden = false;
    renderTray();
    problemEl.focus();
    return;
  }
  ask(approvedNow().map(itemFor));
});
const finishEarlier = () => ask(earlier.map(itemForJob));
finishBtn.addEventListener('click', finishEarlier);
onFinish(job => ask([itemForJob(job)]));
connectBtn.addEventListener('click', openConnection);
$('run-stop-btn').addEventListener('click', () => $('replace-cancel-btn').click());
$('run-retry-btn').addEventListener('click', () => {
  if (isBusy()) return;
  // The files are the ones the user confirmed. A changed one is left out.
  start(run.items.filter(i => !['done', 'waiting', 'restored'].includes(i.status)));
});
$('run-more-btn').addEventListener('click', () => {
  // Photos that are done leave the compressor, the others stay.
  removeFiles(f => f.replaced || f.rejected || keptAsIs(f));
  if (run && run.items.every(i => ['done', 'restored'].includes(i.status))) run = null;
  openLibrary();
});

onEnd(jobId => {
  const item = run?.items.find(i => i.jobId === jobId);
  if (item) item.status = 'restored';
});
$('history-back-btn').addEventListener('click', openLibrary);
$('gallery-history-btn').addEventListener('click', () => {
  switchView('summary');
  $('history-card').open = true;
  $('history-title').focus();
});

trayBtn.addEventListener('click', () => {
  if (trayBtn.textContent === 'Finish') {
    finishEarlier();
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

// Photos that are replaced, or that cannot be, leave the compressor. They stay
// on the finish page until the user goes on. A photo from Immich whose original
// the user accepted leaves whenever the user goes to the library, the start page
// or back to the compressor, because nothing is left to do for it.
const keptAsIs = f => f.source?.kind === 'immich' && f.decision === 'accepted_original';
function dropHandled({ originals = false } = {}) {
  const handled = f => (!run?.active && (f.replaced || f.rejected)) || (originals && keptAsIs(f));
  if (!state.files.some(handled)) return;
  removeFiles(handled);
  if (state.currentView !== 'wizard') return;
  if (!state.files.length) {
    openLibrary();
    return;
  }
  renderWizardItem();
  renderFilmstrip();
}

document.addEventListener('viewchange', () => {
  if (state.currentView === 'summary') seen = true;
  else {
    problem = '';
    dropHandled({ originals: ['gallery', 'wizard', 'upload'].includes(state.currentView) });
  }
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
