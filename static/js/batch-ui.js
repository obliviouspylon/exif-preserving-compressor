// ---------------------------------
// BATCH OPTIMIZATION PANEL (Phase 2, O05)
// ---------------------------------
// "Optimize all pending" in the filmstrip sidebar. Runs the per-image
// optimizer (optimizer-ui.js) over every image not yet reviewed, several at a
// time, through the queue in optimizer/batch.js. The image on screen comes
// first: the batch waits while its encode or score runs.
//
// Recommendations load into their images like a single-image run, but no
// image is accepted. The summary keeps projected savings (verified
// recommendations) apart from actual savings (accepted files).

import { state } from './state.js';
import { formatBytes, escapeHtml } from './format.js';
import { validatePolicy } from './optimizer/policy.js';
import { qualityCap } from './jpeg/encoder.js';
import { createBatch, batchLimits, batchSummary, QUEUE_STATES } from './optimizer/batch.js';
import { runOptimization, policyFor, thoroughWarning, allowAbove85, renderOptimizer, megapixels } from './optimizer-ui.js';
import { foregroundBusy } from './wizard.js';
import { renderFilmstrip, onFilmstripRender } from './filmstrip.js';

const $ = id => document.getElementById(id);
const els = {
  start: $('batch-start-btn'),
  controls: $('batch-controls'),
  pause: $('batch-pause-btn'),
  skip: $('batch-skip-btn'),
  stop: $('batch-stop-btn'),
  status: $('batch-status'),
  summary: $('batch-summary'),
};

// An image the batch may optimize: still in the queue, not reviewed and not already running.
function eligible(fileItem) {
  return state.files.includes(fileItem) && fileItem.decision === 'pending' &&
    !(fileItem.optimizer && fileItem.optimizer.status === 'optimizing');
}

const limits = batchLimits({ cores: navigator.hardwareConcurrency, memoryGb: navigator.deviceMemory });

const batch = createBatch({
  limits,
  megapixels,
  run: (fileItem, gate) => runOptimization(fileItem, { gate }),
  eligible,
  foregroundBusy,
  onChange: () => scheduleRender(),
});

// Test and diagnostics hook. A test may change the limits before it starts.
window.__batchOptimizer = Object.assign(batch, { limits });

function startBatch() {
  const files = state.files.filter(eligible);
  if (!files.length) return;
  for (const f of files) {
    const errors = validatePolicy(policyFor(f), { allowAbove85: allowAbove85(), limit: qualityCap(f) });
    if (errors.length) {
      els.status.textContent = `Fix the optimizer settings first (${f.name}): ${errors.join('. ')}.`;
      return;
    }
  }
  // One warning for the whole batch when any image uses Thorough.
  const thorough = files.filter(f => policyFor(f).mode === 'thorough');
  const warning = thorough.length ? thoroughWarning(policyFor(thorough[0]), thorough) : null;
  if (warning && !confirm(warning)) return;
  batch.start(files);
}

els.start.addEventListener('click', startBatch);
els.pause.addEventListener('click', () => {
  if (batch.state().status === 'paused') batch.resume(); else batch.pause();
});
els.skip.addEventListener('click', () => batch.skip());
els.stop.addEventListener('click', () => batch.stop());

function statusText(b) {
  if (b.status === 'idle') return '';
  const n = `${b.finished} of ${b.total} done`;
  if (b.status === 'done') return `Batch finished: ${b.total} image${b.total === 1 ? '' : 's'}. Review each recommendation before you accept it.`;
  if (b.status === 'stopped') return `Batch stopped: ${n}.`;
  if (b.status === 'paused') return `Batch paused: ${n}.`;
  const f = b.current;
  if (!f) return `Batch: ${n}.`;
  const p = f.optimizer && f.optimizer.progress;
  const where = p ? `, quality ${p.quality}` : '';
  const wait = b.waiting ? ' Waiting for the image on screen.' : '';
  const others = b.running.length - 1;
  const more = others ? ` and ${others} more` : '';
  return `Optimizing ${f.name}${where}${more}: ${n}.${wait}`;
}

const ROWS = ['recommended', 'no-qualifying-result', 'needs-review', 'failed', 'cancelled', 'accepted', 'kept-original'];

// Also runs after every filmstrip render.
function renderSummary() {
  const files = state.files;
  const b = batch.state();
  els.start.disabled = !(b.status === 'running' || b.status === 'paused') && !files.some(eligible);
  const touched = files.some(f => f.optimizer || f.batchQueued);
  els.summary.hidden = !touched;
  if (!touched) return;
  const s = batchSummary(files);
  const row = (label, value) => `<dt>${escapeHtml(label)}</dt><dd>${value}</dd>`;
  let html = '';
  for (const k of ROWS) {
    if (s.counts[k]) html += row(QUEUE_STATES[k][0].toUpperCase() + QUEUE_STATES[k].slice(1), s.counts[k]);
  }
  html += row('Not processed yet', s.unprocessed);
  html += row('Original total', formatBytes(s.originalBytes));
  html += row('Projected savings', formatBytes(s.projectedSavedBytes));
  html += row('Actual savings', formatBytes(s.actualSavedBytes));
  html += '<p class="batch-note">Projected savings are verified recommendations awaiting review. Nothing is accepted for you.</p>';
  els.summary.innerHTML = html;
}

function render() {
  const b = batch.state();
  const active = b.status === 'running' || b.status === 'paused';
  els.start.hidden = active;
  els.controls.hidden = !active;
  els.pause.textContent = b.status === 'paused' ? 'Resume' : 'Pause';
  els.status.textContent = statusText(b);
  renderFilmstrip(); // also renders the summary
  const shown = state.files[state.currentIndex];
  if (shown) renderOptimizer(shown);
}

let frame = 0;
function scheduleRender() {
  if (frame) return;
  frame = requestAnimationFrame(() => { frame = 0; render(); });
}

document.addEventListener('optimizer-queue-change', scheduleRender);
onFilmstripRender(renderSummary);
