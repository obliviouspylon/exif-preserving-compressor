// The "Prepare for Immich" page (A07): what would be replaced, what is
// blocked and why, and the prepared files as a download. Nothing on this page
// changes Immich. Server text is only ever set with textContent.
import { immich } from './client.js';
import { stageStore } from './stage-store.js';
import { preparePhotos } from './staging.js';
import { approvedBlob, manifestTotals, replacementChoice, restoreList, scopeOf } from './replace-plan.js';
import { onApprovalChange } from '../approval.js';
import { state } from '../state.js';
import { switchView } from '../views.js';
import { formatBytes } from '../format.js';
import { zipNames } from '../report.js';
import { runWorkerTask } from '../worker-client.js';

const $ = id => document.getElementById(id);
const openBtn = $('replace-open-btn');
const preparedBtn = $('gallery-prepared-btn');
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

let jobs = [];
let blocked = []; // from the last preparation, kept until the next one
let choice = null; // { kept, undecided } of the queue, or null from the gallery
let controller = null;
let returnTo = 'summary';

const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const photos = n => `${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}`;
const scope = () => scopeOf(immich.state());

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
  const change = c.kind === 'compressed' ? 'Compressed' : 'Original picture';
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
    el('td', c.score === null ? change : `${change}, score ${c.score.toFixed(1)}`),
    el('td', fields.length ? fields.join('; ') : 'None'),
    el('td', restoreList(job.snapshot).join(', ') || 'Nothing'),
    action,
  );
  return tr;
}

function render() {
  renderTotals();
  rowsEl.replaceChildren(...jobs.map(jobRow));
  listEl.hidden = jobs.length === 0;
  blockedEl.hidden = blocked.length === 0;
  blockedRows.replaceChildren(...blocked.map(b => el('li', `${b.name}: ${b.blockers.join(' ')}`)));
  exportBtn.disabled = !!controller || jobs.length === 0;
  removeAllBtn.disabled = !!controller || jobs.length === 0;
  preparedBtn.hidden = jobs.length === 0;
  preparedBtn.textContent = `Prepared photos (${jobs.length.toLocaleString()})`;
}

// Reads the account's prepared photos again. A disconnect during the read
// leaves the list empty.
async function reload() {
  const s = scope();
  let next = [];
  try {
    if (s) next = await stageStore.jobs(s);
  } catch (err) {
    statusEl.textContent = `The browser's storage could not be read: ${err?.message || err}`;
  }
  jobs = scope() ? next : [];
  render();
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
}

async function prepare() {
  const { approved, kept, undecided } = replacementChoice(state.files);
  choice = { kept, undecided };
  blocked = [];
  statusEl.textContent = '';
  await reload();
  // A photo already prepared with these exact bytes is not prepared again.
  const ready = new Map(jobs.map(j => [j.id, j]));
  const todo = approved.filter(f => {
    const job = ready.get(f.stagedJobId);
    return !job || job.candidate.sha256 !== approvedBlob(f)?.sha256;
  });
  if (!todo.length) {
    statusEl.textContent = `${photos(jobs.length)} prepared. Nothing was changed in Immich.`;
    return;
  }

  controller = new AbortController();
  progress.hidden = false;
  cancelBtn.hidden = false;
  progress.max = todo.length;
  render();
  let end;
  try {
    const results = await preparePhotos(todo, {
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        progress.value = done;
        statusEl.textContent = `Checking and storing photos: ${done.toLocaleString()} of ${total.toLocaleString()} done…`;
      },
    });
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
  prepare();
});

preparedBtn.addEventListener('click', async () => {
  choice = null;
  blocked = [];
  statusEl.textContent = '';
  openPage('gallery');
  await reload();
});

$('replace-back-btn').addEventListener('click', () => {
  controller?.abort();
  switchView(returnTo);
});
cancelBtn.addEventListener('click', () => controller?.abort());
removeAllBtn.addEventListener('click', () => removeJobs(jobs.map(j => j.id)));

// --- Local export ------------------------------------------------------------

export async function zipStored(list, kind) {
  const names = zipNames(list.map(j => j.source.name));
  const files = [];
  for (const [i, job] of list.entries()) {
    const blob = await stageStore.blob(job.id, kind);
    if (!blob) throw new Error(`${job.source.name} is no longer in the browser's storage. Prepare it again.`);
    files.push({ name: names[i], blob });
  }
  return runWorkerTask('generate_zip', { files });
}

exportBtn.addEventListener('click', async () => {
  exportBtn.disabled = true;
  statusEl.textContent = 'Making the ZIP…';
  try {
    saveBlob(await zipStored(jobs, 'candidate'), 'immich-new-files.zip');
    statusEl.textContent = 'The ZIP with the new files was handed to the browser as a download.';
  } catch (err) {
    statusEl.textContent = `The ZIP could not be made: ${err?.message || err}`;
  } finally {
    exportBtn.disabled = jobs.length === 0;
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
  if (s.connected) {
    reload();
    return;
  }
  controller?.abort();
  jobs = [];
  blocked = [];
  statusEl.textContent = '';
  render();
  if (state.currentView === 'replace') switchView(state.files.length ? 'summary' : 'upload');
});
