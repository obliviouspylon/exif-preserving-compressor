// The video page: the list of videos and what the user can do with each.
import { get, mediaUrl, post } from './api.js';
import * as compare from './compare.js';
import { count, duration, element, saving, size } from './format.js';
import * as immich from './immich.js';
import * as picker from './picker.js';
import * as returned from './returned.js';

const $ = id => document.getElementById(id);
const PAGE = 50;
const FILTERS = [
  ['all', 'All', () => true],
  ['waiting', 'Waiting', j => j.status === 'queued' || j.status === 'running'],
  ['ready', 'To review', j => j.status === 'ready'],
  ['approved', 'Approved', j => j.status === 'approved'],
  ['replaced', 'Replaced', j => j.status === 'replaced'],
  ['other', 'Original kept', j => ['kept', 'failed', 'stopped', 'rejected'].includes(j.status)],
];
const NOTES = {
  queued: () => 'Waiting',
  running: () => 'Compressing',
  ready: j => `Ready to review. Lowest score ${j.result.score.toFixed(1)}.`,
  approved: j => {
    if (!j.fromImmich) return `Approved. Saved as ${j.output}`;
    const { status, message, doing } = j.replace ?? {};
    if (status === 'waiting') return 'Waiting to be replaced in Immich.';
    if (status === 'working') return `Replacing. ${doing}`;
    if (status === 'kept') return `Not replaced, Immich is unchanged. ${message ?? ''}`;
    if (status === 'restored') return message;
    if (j.replace?.originalGone) return message;
    if (status) return `${j.replace.final ? 'Not replaced' : 'Replacement not finished'}. ${message ?? ''}`;
    return 'Approved. Not replaced in Immich.';
  },
  replaced: j => (j.replace?.status === 'restored' ? j.replace.message : `Replaced. The original is in the Immich trash. ${j.replace?.message ?? ''}`),
  rejected: () => 'Rejected. The copy was removed.',
  stopped: () => 'Stopped.',
  kept: j => `Original kept. ${j.reason ?? ''}`,
  failed: j => `Failed, original kept. ${j.reason ?? ''}`,
};
let state = { jobs: [], revision: 0, current: null, paused: false, timeLeft: null };
let filter = 'all';
let shown = PAGE;

function problem(text) {
  $('problem').textContent = text ?? '';
  $('problem').hidden = !text;
}

// Runs one action, then shows the new state.
async function act(route, body) {
  try {
    const result = await post(route, body);
    problem(null);
    apply(result.state);
    return result;
  } catch (e) {
    problem(e.message);
    await poll();
    return null;
  }
}

function button(label, job, run, className = 'nav-btn') {
  const node = element('button', { type: 'button', className, textContent: label });
  // Names the video for screen readers.
  node.setAttribute('aria-label', `${label}: ${job.name}`);
  node.dataset.key = `${job.id} ${label}`;
  node.addEventListener('click', run);
  return node;
}

function actionsOf(job) {
  const send = route => () => act(route, { id: job.id });
  if (job.status === 'ready') return [button('Compare', job, () => compare.open(job, state.jobs)), button('Approve', job, send('approve')), button('Reject', job, send('reject'))];
  if (job.status === 'running' || job.status === 'queued') return [button('Stop', job, send('stop'))];
  if (job.fromImmich && ['approved', 'replaced'].includes(job.status)) {
    const { status, final, started, canRestore, canGiveUp, originalGone } = job.replace ?? {};
    if (status === 'working' || status === 'waiting') return [];
    const save = element('a', { className: 'nav-btn', href: `${mediaUrl('video', job.id, 'copy')}?save`, textContent: 'Save copy' });
    save.setAttribute('aria-label', `Save copy: ${job.name}`);
    save.dataset.key = `${job.id} Save copy`;
    const remove = () => { if (confirm(`Remove ${job.name} from the list and delete its compressed copy? The original in Immich stays.`)) send('remove')(); };
    const restore = () => { if (confirm(`Take the original of ${job.name} out of the Immich trash? The compressed video stays in Immich too.`)) send('restore')(); };
    const giveUp = () => { if (confirm(`End the replacement of ${job.name}? The original stays, and the compressed video that was uploaded stays in Immich too.`)) send('give-up')(); };
    if (originalGone) {
      const saveOriginal = element('a', { className: 'main-btn', href: `${mediaUrl('video', job.id, 'original')}?save`, textContent: 'Save original' });
      saveOriginal.setAttribute('aria-label', `Save original: ${job.name}`);
      saveOriginal.dataset.key = `${job.id} Save original`;
      const removeLast = () => { if (confirm(`Delete the original of ${job.name}? Immich does not have it any more, so this may be the last copy. This cannot be undone.`)) act('remove', { id: job.id, lastCopy: true }); };
      return [saveOriginal, save, button('Remove from list', job, removeLast)];
    }
    const done = job.status === 'replaced';
    const mayRestore = immich.canReplace && status !== 'restored' && (done || canRestore);
    return [
      immich.canReplace && !done && !final ? button(started ? 'Finish replacing' : 'Replace', job, started ? () => act('replace', { ids: [job.id] }) : () => replace([job]), 'main-btn') : null,
      mayRestore ? button('Restore original', job, restore) : null,
      done || final ? null : save,
      immich.canReplace && canGiveUp ? button('Give up', job, giveUp) : null,
      status === 'kept' && !started ? button('Compress again', job, send('again')) : null,
      done || final ? button('Remove from list', job, send('remove')) : started ? null : button('Remove from list', job, remove),
    ].filter(Boolean);
  }
  if (job.status === 'approved') return [button('Remove from list', job, send('remove'))];
  return [button('Compress again', job, send('again')), button('Remove from list', job, send('remove'))];
}

function row(job) {
  const result = job.result;
  const node = element(
    'li',
    { className: 'job', title: job.input ?? 'From Immich' },
    element('span', { className: 'job-name', textContent: job.name }),
    element('span', { className: 'job-note', textContent: `${job.fromImmich ? 'Immich. ' : ''}${NOTES[job.status](job)}` }),
    element('span', { className: 'job-size' }, result ? `${size(result.bytes)} to ${size(result.newBytes)}` : size(job.size), result ? element('strong', { textContent: saving(result.bytes, result.newBytes) }) : null),
    element('span', { className: 'job-actions' }, ...actionsOf(job)),
  );
  node.dataset.status = job.status;
  return node;
}

function renderList() {
  const { jobs } = state;
  $('filters').hidden = !jobs.length;
  $('filters').replaceChildren(...FILTERS.map(([id, label, test]) => {
    const node = element('button', { type: 'button', className: 'segmented-btn', textContent: `${label} (${jobs.filter(test).length})` });
    node.dataset.key = `filter ${id}`;
    node.setAttribute('aria-pressed', String(id === filter));
    node.addEventListener('click', () => { filter = id; shown = PAGE; render(); });
    return node;
  }));
  const list = jobs.filter(FILTERS.find(f => f[0] === filter)[2]);
  $('empty').hidden = jobs.length > 0;
  $('jobs').replaceChildren(...list.slice(0, shown).map(row));
  $('more').hidden = list.length <= shown;
  const ready = jobs.filter(j => j.status === 'ready');
  $('approve-all').hidden = !ready.length;
  $('approve-all').textContent = `Approve all ${ready.length} to review`;
  const waiting = toReplace();
  $('replace-all').hidden = !waiting.length || immich.replacing;
  $('replace-all').textContent = `Replace ${count(waiting.length, 'approved video')} in Immich`;
  $('stop-replacing').hidden = !immich.replacing;
}

// Approved Immich videos that no replacement has started for.
const toReplace = () => (immich.canReplace ? state.jobs.filter(j => j.fromImmich && j.status === 'approved' && !j.replace?.final && !j.replace?.started && !['waiting', 'working'].includes(j.replace?.status)) : []);
const replace = jobs => immich.confirmReplace(jobs, () => act('replace', { ids: jobs.map(j => j.id) }));

function render() {
  // The list is built anew, so the focus goes back to the same button.
  const key = document.activeElement?.dataset?.key;
  renderList();
  if (key && document.activeElement === document.body) [...document.querySelectorAll('[data-key]')].find(n => n.dataset.key === key)?.focus();
  compare.refresh(state.jobs);
}

function renderProgress() {
  const { jobs, current, paused, timeLeft, others, othersRun, notice } = state;
  const queued = jobs.filter(j => j.status === 'queued').length;
  const running = current && jobs.find(j => j.id === current.id);
  const now = running ? `${running.name}: ${current.step}${current.done === null ? '' : `, ${Math.floor(current.done * 100)}%`}`
    : othersRun ? 'Another user\'s video is being compressed.' : paused && queued ? 'Paused.' : queued ? 'Waiting.' : jobs.length ? 'All videos in the list are done.' : 'No videos in the list.';
  if ($('now').textContent !== now) $('now').textContent = now;
  $('now-progress').hidden = !running;
  if (running && current.done !== null) $('now-progress').value = current.done;
  else $('now-progress').removeAttribute('value');
  const done = jobs.filter(j => j.result);
  const saved = done.reduce((n, j) => n + j.result.bytes - j.result.newBytes, 0);
  $('summary').textContent = [
    notice ?? '',
    queued ? `${count(queued, 'video')} waiting.` : '',
    others ? `${count(others, 'Immich video')} of ${state.immich?.account ? 'other users' : 'users who are signed out here'} in the list.` : '',
    paused && running && queued ? 'The list pauses after this video.' : '',
    timeLeft && (queued || running) ? `About ${duration(timeLeft)} left.` : '',
    done.length ? `${size(saved)} saved with ${count(done.length, 'copy', 'copies')}.` : '',
  ].filter(Boolean).join(' ');
  $('pause').hidden = !queued && !others && !(running && paused);
  $('pause').textContent = paused ? 'Continue' : 'Pause';
}

function apply(next) {
  // An older answer that arrived late.
  if (next.revision < state.revision) return;
  const changed = next.jobs !== undefined && next.revision !== state.revision;
  state = { ...state, ...next };
  // First: the list shows other buttons when the user may replace videos.
  if (next.immich) immich.render(next.immich);
  if (changed) render();
  renderProgress();
  if (next.warnings) {
    $('warnings').textContent = next.warnings.join(' ');
    $('warnings').hidden = !next.warnings.length;
  }
}

let lost = false;
async function poll() {
  try {
    apply(await get(`state?revision=${state.revision}`));
    if (lost) problem(null);
    lost = false;
  } catch (e) {
    lost = true;
    problem(e.message);
  }
}

// Shows the next video to review, or closes the comparison.
async function decide(route) {
  const next = compare.neighbour(state.jobs, 1);
  const done = await act(route, { id: compare.currentId() });
  // A problem is shown on the page behind the dialog.
  if (!done || !next) return compare.close();
  compare.open(state.jobs.find(j => j.id === next.id), state.jobs);
}

$('choose').addEventListener('click', picker.choose);
$('pause').addEventListener('click', () => act('pause', { paused: !state.paused }));
$('more').addEventListener('click', () => { shown += PAGE; render(); });
$('approve-all').addEventListener('click', async () => {
  const ready = state.jobs.filter(j => j.status === 'ready');
  if (!confirm(`Approve ${count(ready.length, 'copy', 'copies')} without comparing the ones you have not looked at? The originals stay.`)) return;
  $('approve-all').disabled = true;
  const problems = [];
  for (const job of ready) if (!await act('approve', { id: job.id })) problems.push($('problem').textContent);
  $('approve-all').disabled = false;
  if (problems.length) problem(problems.join(' '));
});
$('replace-all').addEventListener('click', () => replace(toReplace()));
$('stop-replacing').addEventListener('click', () => act('stop-replacing', {}));
$('approve').addEventListener('click', () => decide('approve'));
$('reject').addEventListener('click', () => decide('reject'));
for (const [id, step] of [['previous-job', -1], ['next-job', 1]]) {
  $(id).addEventListener('click', () => { const next = compare.neighbour(state.jobs, step); if (next) compare.open(next, state.jobs); });
}
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));

picker.setUp(result => {
  apply(result.state);
  problem(result.skipped.length ? result.skipped.map(s => `${s.name}: ${s.reason}`).join(' ') : null);
});
immich.setUp({
  state: apply,
  added: result => {
    if (result.state) apply(result.state);
    problem(result.problem ?? (result.skipped?.length ? result.skipped.map(s => `${s.name}: ${s.reason}`).join(' ') : null));
  },
});
compare.setUp();
returned.setUp();

(async function loop(first) {
  await poll();
  if (first && !lost) immich.openFromLink(immich.signedIn);
  setTimeout(loop, document.hidden ? 5000 : 1000);
})(true);
