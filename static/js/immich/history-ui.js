// The list of replaced photos on the finish page: a filter, pages, a restore
// button for each photo, and a way to clear the list.
import { immich } from './client.js';
import { stageStore } from './stage-store.js';
import { newAssetId } from './journal.js';
import { scopeOf } from './replace-plan.js';
import { STATUS_TEXT, filterRows, historyRows, isClearable, pageOf } from './history.js';
import { isBusy, openDetails, reloadRecords, runTask, saveOriginal } from './replace-ui.js';
import { originalGone } from './steps.js';
import { canGiveUp, canRestore, giveUp, restoreOriginal } from './trash.js';

const $ = id => document.getElementById(id);
const card = $('history-card');
const body = $('history-rows');
const statusEl = $('history-status');
const clearDialog = $('history-clear-dialog');
const text = $('history-text');
const status = $('history-state');
const days = $('history-days');

let rows = [];
let page = 1;
const messages = new Map(); // job ID to what a restore said
const thumbs = new Map(); // asset ID to an object URL, for the page on screen
let onEnded = () => {};
let onFinishClick = () => {};

const count = n => `${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}`;
const two = n => String(n).padStart(2, '0');
const localTime = iso => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

// Sets the picture of one asset, from Immich.
export async function showThumb(img, assetId) {
  if (!thumbs.has(assetId)) {
    // The promise is kept, so one picture is not asked for twice.
    thumbs.set(assetId, immich.thumbnail(assetId, 'thumbnail').then(blob => URL.createObjectURL(blob)));
  }
  try {
    img.src = await thumbs.get(assetId);
  } catch {
    thumbs.delete(assetId); // perhaps Immich has not made it yet
  }
}
function dropThumbs(keep = new Set()) {
  for (const [id, url] of thumbs) {
    if (keep.has(id)) continue;
    thumbs.delete(id);
    url.then(u => URL.revokeObjectURL(u), () => {});
  }
}

const cell = (...content) => {
  const td = document.createElement('td');
  td.append(...content);
  return td;
};

// A date and a time that break only between the two.
const when = text => cell(...text.split(' ').flatMap((part, i) => {
  const span = document.createElement('span');
  span.className = 'history-when';
  span.textContent = part;
  return i ? [' ', span] : [span];
}));

function rowFor({ job, name, status: state, taken, at }) {
  const tr = document.createElement('tr');
  const img = document.createElement('img');
  img.className = 'history-thumb';
  img.alt = '';
  showThumb(img, newAssetId(job) ?? job.source.assetId);
  const head = document.createElement('th');
  head.scope = 'row';
  head.className = 'history-name';
  head.textContent = name;
  const action = cell();
  if (state !== 'replaced') action.append(STATUS_TEXT[state]);
  const add = (label, description, run, more = '') => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `nav-btn ${more}`.trim();
    button.textContent = label;
    button.disabled = isBusy();
    button.setAttribute('aria-label', description);
    button.addEventListener('click', run);
    action.append(' ', button);
  };
  if (state === 'open') {
    add('Finish', `Finish replacing ${name}`, () => onFinishClick(job), 'history-finish');
    if (canGiveUp(job)) add('Give up', `Give up replacing ${name}`, () => end(job));
  }
  if (state === 'replaced' && canRestore(job, immich.state())) add('Restore', `Restore the original of ${name}`, () => restore(job));
  if (originalGone(job)) add('Save original', `Save the original of ${name}`, async () => tell(await saveOriginal(job)));
  const why = messages.get(job.id) ?? (['open', 'stopped'].includes(state) ? job.events.at(-1)?.message : null);
  if (why) {
    const note = document.createElement('div');
    note.className = 'finish-problem';
    note.textContent = why;
    action.append(note);
  }
  tr.append(cell(img), head, when(taken ? taken.slice(0, 16).replace('T', ' ') : 'Unknown'), when(localTime(at)), action);
  return tr;
}

function render() {
  card.hidden = !immich.connected;
  $('history-title').textContent = `Replaced photos (${rows.length.toLocaleString()})`;
  $('gallery-history-btn').textContent = `Replaced photos (${rows.length.toLocaleString()})`;
  const shown = filterRows(rows, { text: text.value, status: status.value, days: Number(days.value) });
  const view = pageOf(shown, page);
  page = view.page;
  dropThumbs(new Set(view.rows.map(r => newAssetId(r.job) ?? r.job.source.assetId)));
  body.replaceChildren(...view.rows.map(rowFor));
  $('history-filter').hidden = rows.length === 0;
  $('history-list').hidden = view.rows.length === 0;
  $('history-empty').hidden = view.rows.length > 0;
  $('history-empty').textContent = rows.length ? 'No photo matches the filter.' : 'No photos replaced yet.';
  $('history-pages').hidden = view.pages === 1;
  $('history-page').textContent = `Page ${view.page} of ${view.pages}`;
  $('history-prev').disabled = view.page === 1;
  $('history-next').disabled = view.page === view.pages;
  $('history-clear-btn').hidden = !rows.some(r => isClearable(r.job));
  $('history-clear-btn').disabled = isBusy();
}

function tell(text) {
  statusEl.textContent = text;
  statusEl.focus();
}

const restore = job => settle(job, `Restoring ${job.source.name}…`, restoreOriginal);

function end(job) {
  if (confirm(`End the replacement of ${job.source.name}? The original stays, and the new photo that was uploaded stays in Immich too.`)) settle(job, `Ending the replacement of ${job.source.name}…`, giveUp);
}

// Runs fn on one photo and says how it went.
async function settle(job, doing, fn) {
  if (isBusy()) return;
  statusEl.textContent = doing;
  let r;
  try {
    r = await runTask(signal => fn(job, { signal }));
  } catch (err) {
    r = { ok: false, message: err?.message || String(err) };
  }
  if (r.ok) messages.delete(job.id);
  else messages.set(job.id, r.message);
  if (r.ok) onEnded(job.id);
  await reloadRecords();
  document.dispatchEvent(new Event('librarychange'));
  tell(`${job.source.name}: ${r.message}`);
}

for (const field of [text, status, days]) {
  field.addEventListener('input', () => {
    page = 1;
    render();
  });
}
$('history-filter').addEventListener('submit', e => e.preventDefault());
for (const [id, step] of [['history-prev', -1], ['history-next', 1]]) {
  $(id).addEventListener('click', () => {
    page += step;
    render();
    // The button may be off now, and the new rows are above it.
    $('history-list').focus();
  });
}
$('history-details-btn').addEventListener('click', () => openDetails('summary'));

$('history-clear-btn').addEventListener('click', () => {
  const clearable = rows.filter(r => isClearable(r.job)).length;
  const stay = rows.length - clearable;
  $('history-clear-text').textContent = `This removes ${count(clearable)} from the list in this browser. Nothing changes in Immich.`;
  $('history-clear-rest').hidden = stay === 0;
  $('history-clear-rest').textContent = `${count(stay)} ${stay === 1 ? 'stays' : 'stay'} in the list, because ${stay === 1 ? 'it is' : 'they are'} not finished or the checksum is not saved in Immich yet.`;
  clearDialog.showModal();
});
$('history-clear-cancel').addEventListener('click', () => clearDialog.close());
$('history-clear-start').addEventListener('click', async () => {
  clearDialog.close();
  const scope = scopeOf(immich.state());
  if (!scope || isBusy()) return;
  let end;
  try {
    end = `${count(await stageStore.clearHistory(scope))} removed from the list.`;
  } catch (err) {
    end = `The list could not be cleared: ${err?.message || err}`;
  }
  await reloadRecords();
  statusEl.textContent = end;
  statusEl.focus();
});

document.addEventListener('replacechange', e => {
  rows = historyRows(e.detail);
  render();
});
immich.onChange(s => {
  if (s.connected) return;
  rows = [];
  page = 1;
  messages.clear();
  dropThumbs();
  statusEl.textContent = '';
  $('history-filter').reset();
  if (clearDialog.open) clearDialog.close();
  render();
});

// fn(job ID) runs after an original was restored from the list, or a
// replacement was ended there.
export function onEnd(fn) { onEnded = fn; }

// fn(job) goes on with a photo that is not finished.
export function onFinish(fn) { onFinishClick = fn; }
