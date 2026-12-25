// ---------------------------------
// PER-IMAGE OPTIMIZER PANEL (Phase 2, O04)
// ---------------------------------
// "Optimize this image" beside the quality slider, its settings, live
// progress, the outcome and the table of tested candidates.
//
// Rules from spec 2.2:
// - A recommendation never accepts anything. It loads the verified candidate
//   into the viewer and moves the slider without a new encode.
// - An image with an accepted compressed file keeps it until the user clicks
//   "Load recommended candidate".
// - The slider is disabled while this image is being optimized. Cancel
//   first to move it.
// - With no qualifying result, the current candidate and decision stay.
//
// fileItem.optimizer = { run, status, progress, result, policy, superseded }

import { state } from './state.js';
import { formatBytes, escapeHtml } from './format.js';
import {
  DEFAULT_POLICY, PRESETS, MODES, validatePolicy, policyForEncoder, MAX_QUALITY_FIELD,
} from './optimizer/policy.js';
import { estimateSeconds, formatEstimate } from './optimizer/search.js';
import { encoderFor, qualityCap } from './jpeg/encoder.js';
import { optimizeImage } from './optimizer/controller.js';
import { loadVerifiedCandidate, selectQuality } from './wizard.js';
import { qualitySlider } from './dom.js';
import { outputType } from './output-format.js';

const STORAGE_KEY = 'optimizer-policy-v1';
const $ = id => document.getElementById(id);

const els = {
  group: $('optimizer-group'),
  button: $('optimize-btn'),
  cancel: $('optimize-cancel-btn'),
  estimate: $('optimizer-estimate'),
  settings: $('optimizer-settings'),
  summary: $('optimizer-policy-summary'),
  preset: $('opt-preset'),
  minScore: $('opt-min-score'),
  minSavedPct: $('opt-min-saved-pct'),
  minSavedKiB: $('opt-min-saved-kib'),
  minQuality: $('opt-min-quality'),
  maxQuality: $('opt-max-quality'),
  mode: $('opt-mode'),
  colourShift: $('opt-colour-shift'),
  thisImageOnly: $('opt-this-image-only'),
  errors: $('optimizer-errors'),
  status: $('optimizer-status'),
  load: $('optimizer-load-btn'),
  candidates: $('optimizer-candidates'),
  table: $('optimizer-candidates-body'),
};

// ---- policy ----
function loadSavedPolicy() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    // The limit saved by policy v1 was on another scale, so it is dropped.
    if (saved) delete saved.maxMeanRgbError;
    const policy = { ...DEFAULT_POLICY, ...saved };
    if (saved && Object.keys(MAX_QUALITY_FIELD).every(e => validatePolicy(policyForEncoder(policy, e), { allowAbove85: true }).length === 0)) {
      return policy;
    }
  } catch { /* fall back to the default */ }
  return { ...DEFAULT_POLICY };
}

state.optimizerPolicy = loadSavedPolicy();

function currentFile() {
  return state.files[state.currentIndex] || null;
}

function allowAbove85() {
  return !!($('allow-above-85') && $('allow-above-85').checked);
}

export { allowAbove85, megapixels };

// This image's own settings, else the saved ones, with every encoder's limit.
function settingsFor(fileItem) {
  return (fileItem && fileItem.optimizerPolicy) || state.optimizerPolicy;
}

// The policy for this image and its encoder.
export function policyFor(fileItem) {
  return policyForEncoder(settingsFor(fileItem), fileItem ? encoderFor(fileItem) : 'browser');
}

// The highest quality belongs to the encoder of the image on screen. The
// other encoders keep their own.
function readForm(fileItem) {
  const num = el => (el.value.trim() === '' ? NaN : Number(el.value));
  const settings = settingsFor(fileItem);
  const encoder = fileItem ? encoderFor(fileItem) : 'browser';
  return {
    ...DEFAULT_POLICY,
    maxQuality: settings.maxQuality,
    maxQualityMozjpeg: settings.maxQualityMozjpeg,
    maxQualityWebp: settings.maxQualityWebp,
    preset: els.preset.value,
    minScore: num(els.minScore),
    minSavedPct: num(els.minSavedPct),
    minSavedBytes: Math.round(num(els.minSavedKiB) * 1024),
    minQuality: num(els.minQuality),
    [MAX_QUALITY_FIELD[encoder]]: num(els.maxQuality),
    mode: els.mode.value,
    maxColourShift: num(els.colourShift),
  };
}

function writeForm(policy, ownPolicy) {
  els.preset.value = PRESETS[policy.preset] ? policy.preset : 'custom';
  els.minScore.value = policy.minScore;
  els.minSavedPct.value = policy.minSavedPct;
  els.minSavedKiB.value = policy.minSavedBytes / 1024;
  els.minQuality.value = policy.minQuality;
  els.maxQuality.value = policy.maxQuality;
  els.mode.value = policy.mode;
  els.colourShift.value = policy.maxColourShift;
  els.thisImageOnly.checked = !!ownPolicy;
}

function describePolicy(policy) {
  const label = PRESETS[policy.preset] ? PRESETS[policy.preset].label : 'Custom';
  const bytes = policy.minSavedBytes > 0 ? `, at least ${formatBytes(policy.minSavedBytes)}` : '';
  return `${label}: SSIMULACRA 2 at least ${policy.minScore}, saves at least ${policy.minSavedPct}%${bytes}, ` +
    `quality ${policy.minQuality} to ${policy.maxQuality}, ${MODES[policy.mode].label} search`;
}

function showErrors(errors) {
  els.errors.hidden = errors.length === 0;
  els.errors.textContent = errors.join('. ');
}

function onFormChange(e) {
  const fileItem = currentFile();
  if (e && e.target === els.preset && els.preset.value !== 'custom') {
    const p = PRESETS[els.preset.value];
    els.minScore.value = p.minScore;
    els.minSavedPct.value = p.minSavedPct;
  } else if (e && (e.target === els.minScore || e.target === els.minSavedPct)) {
    els.preset.value = 'custom';
  }
  const policy = readForm(fileItem);
  const errors = validatePolicy(policyForEncoder(policy, fileItem ? encoderFor(fileItem) : 'browser'),
    { allowAbove85: allowAbove85(), limit: fileItem ? qualityCap(fileItem) : undefined });
  showErrors(errors);
  if (errors.length) return;
  if (els.thisImageOnly.checked && fileItem) {
    fileItem.optimizerPolicy = policy;
  } else {
    if (fileItem) fileItem.optimizerPolicy = null;
    state.optimizerPolicy = policy;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(policy));
    } catch { /* private mode: the policy lasts for this visit */ }
  }
  renderOptimizer(fileItem);
}

for (const el of [els.preset, els.minScore, els.minSavedPct, els.minSavedKiB, els.minQuality, els.maxQuality, els.mode, els.colourShift, els.thisImageOnly]) {
  el.addEventListener('change', onFormChange);
}

// ---- running ----
function megapixels(fileItem) {
  const d = fileItem.dimensions;
  return d ? (d.width * d.height) / 1e6 : 0;
}

// Tells the batch panel and the filmstrip that an image's state changed.
function queueChanged() {
  document.dispatchEvent(new CustomEvent('optimizer-queue-change'));
}

export function thoroughWarning(policy, fileItems) {
  const jpegs = fileItems.filter(f => outputType(f) !== 'image/png');
  if (policy.mode !== 'thorough' || jpegs.length === 0) return null;
  const est = estimateSeconds(policy, 0);
  const sum = jpegs.reduce((acc, f) => {
    const e = estimateSeconds(policy, megapixels(f), undefined, encoderFor(f));
    return { ...est, low: acc.low + e.low, high: acc.high + e.high };
  }, { ...est, low: 0, high: 0 });
  const n = policy.maxQuality - policy.minQuality + 1;
  const what = jpegs.length === 1 ? 'this image' : `${jpegs.length} images`;
  return `Thorough mode encodes all ${n} qualities and fully checks many of them. ` +
    `For ${what} that takes ${formatEstimate(sum)} in this browser. Continue?`;
}

// Loads the verified winner and labels its Blob with the run that verified
// it, for the report (O06). Only these bytes carry the label.
function loadRecommendation(fileItem, result) {
  const b = result.best;
  b.label = {
    runId: result.runId,
    quality: b.quality,
    candidateIdentity: b.candidateIdentity,
    fullScore: b.full ? b.full.ssimulacra2 : null,
    policyRevision: result.policyRevision,
    encoder: result.encoder,
    complete: result.complete,
  };
  b.blob.optimizer = b.label;
  loadVerifiedCandidate(fileItem, b.quality, b.blob, b.analysis);
}

// Starts one optimization of one image and keeps fileItem.optimizer up to
// date. Used by the button and by the batch (O05), which passes a gate.
// Returns { promise, cancel }; the promise never rejects.
export function runOptimization(fileItem, { gate = null } = {}) {
  const policy = policyFor(fileItem);
  const opt = { status: 'optimizing', progress: null, result: null, policy, superseded: false, startedAt: performance.now() };
  fileItem.optimizer = opt;
  opt.run = optimizeImage(fileItem, policy, {
    startQuality: fileItem.quality,
    allowAbove85: allowAbove85(),
    gate,
    onProgress: p => {
      if (fileItem.optimizer !== opt) return;
      opt.progress = p;
      if (currentFile() === fileItem) renderStatus(fileItem);
      queueChanged();
    },
  });
  if (currentFile() === fileItem) renderOptimizer(fileItem);
  queueChanged();
  const promise = opt.run.promise.then(result => {
    if (fileItem.optimizer !== opt) return result; // superseded by a newer run
    opt.result = result;
    opt.status = result.status;
    if (result.status === 'recommended') {
      if (fileItem.decision === 'accepted_compressed') {
        opt.awaitingLoad = true; // never replace an accepted file silently
      } else {
        loadRecommendation(fileItem, result);
      }
    }
    if (currentFile() === fileItem) renderOptimizer(fileItem);
    queueChanged();
    return result;
  });
  return { promise, cancel: () => opt.run.cancel() };
}

function startOptimization() {
  const fileItem = currentFile();
  if (!fileItem) return;
  const policy = policyFor(fileItem);
  const errors = validatePolicy(policy, { allowAbove85: allowAbove85(), limit: qualityCap(fileItem) });
  if (errors.length) {
    showErrors(errors);
    els.settings.open = true;
    return;
  }
  const warning = thoroughWarning(policy, [fileItem]);
  if (warning && !confirm(warning)) return;
  runOptimization(fileItem);
}

// Cancels this image's running optimization. Called by a manual quality
// change such as "View" on a tested candidate.
export function cancelOptimizationFor(fileItem) {
  const opt = fileItem && fileItem.optimizer;
  if (!opt || !opt.run) return;
  if (opt.status === 'optimizing') {
    opt.run.cancel();
  } else if (!opt.result?.best || fileItem.quality !== opt.result.best.quality) {
    opt.superseded = true;
  }
  if (currentFile() === fileItem) renderOptimizer(fileItem);
}

// Whether the optimizer looked and found no smaller file that is good enough,
// and the user has not chosen another quality since.
export function foundNothingGood(fileItem) {
  const opt = fileItem.optimizer;
  return !!opt && !opt.superseded && ['no-qualifying-result', 'budget-exhausted'].includes(opt.status);
}

// Forgets this image's optimization, running or done, because its files no
// longer match the photo's settings.
export function dropOptimization(fileItem) {
  if (!fileItem.optimizer) return;
  if (fileItem.optimizer.status === 'optimizing') fileItem.optimizer.run.cancel();
  fileItem.optimizer = null;
  queueChanged();
}

els.button.addEventListener('click', startOptimization);
els.cancel.addEventListener('click', () => {
  const fileItem = currentFile();
  if (fileItem && fileItem.optimizer && fileItem.optimizer.status === 'optimizing') fileItem.optimizer.run.cancel();
});
els.load.addEventListener('click', () => {
  const fileItem = currentFile();
  const opt = fileItem && fileItem.optimizer;
  if (!opt || !opt.result || !opt.result.best) return;
  opt.awaitingLoad = false;
  loadRecommendation(fileItem, opt.result);
  renderOptimizer(fileItem);
});
els.table.addEventListener('click', e => {
  const btn = e.target.closest('button[data-quality]');
  const fileItem = currentFile();
  if (!btn || !fileItem) return;
  selectQuality(fileItem, Number(btn.dataset.quality));
});

// ---- rendering ----
const STAGE = { encode: 'encoding', full: 'full-resolution check' };

function fmtScore(v) {
  return typeof v === 'number' ? v.toFixed(2) : '–';
}

function renderStatus(fileItem) {
  const opt = fileItem.optimizer;
  els.load.hidden = true;
  if (fileItem.batchQueued) {
    els.status.textContent = 'Queued for batch optimization.';
    els.status.dataset.status = 'queued';
    return;
  }
  if (!opt) {
    els.status.textContent = '';
    els.status.dataset.status = 'none';
    return;
  }
  els.status.dataset.status = opt.status;
  if (opt.status === 'optimizing') {
    const p = opt.progress;
    const elapsed = ((performance.now() - opt.startedAt) / 1000).toFixed(1);
    let text = p ? `Testing quality ${p.quality}: ${STAGE[p.stage]}. ${p.tested} tested, ${p.fullyChecked} fully checked, ${elapsed} s.` : 'Starting…';
    if (p && p.best) text += ` Best verified so far: quality ${p.best.quality}, ${formatBytes(p.best.finalBytes)}.`;
    els.status.textContent = text;
    return;
  }
  const r = opt.result;
  const counts = r.testedSettings.length
    ? ` ${r.testedSettings.length} tested, ${r.fullyCheckedSettings.length} fully checked, ${(r.elapsedMs / 1000).toFixed(1)} s.`
    : '';
  let html;
  if (r.status === 'recommended') {
    const b = r.best;
    html = `<strong>Recommended: quality ${b.quality}</strong>, ${formatBytes(b.finalBytes)}, saves ${b.savedPct.toFixed(1)}%, ` +
      `SSIMULACRA 2 ${fmtScore(b.full.ssimulacra2)}. ${escapeHtml(r.reasons[0])}.${counts}`;
    if (opt.awaitingLoad) {
      html += ' This image already has an accepted compressed file; it stays until you load the recommendation.';
      els.load.hidden = false;
    } else if (opt.superseded) {
      html += ' You changed the quality since.';
    } else {
      html += ' Not accepted yet.';
    }
  } else if (r.status === 'no-qualifying-result') {
    html = `<strong>No qualifying result.</strong> Keep the original, or relax the settings. ${escapeHtml(r.reasons.slice(1).join('. '))}.${counts}`;
  } else if (r.status === 'budget-exhausted') {
    html = `<strong>${escapeHtml(r.reasons[0])}.</strong> Try Thorough mode or a larger budget.${counts}`;
  } else if (r.status === 'unsupported') {
    html = `<strong>Skipped:</strong> ${escapeHtml(r.reasons[0])}.`;
  } else if (r.status === 'cancelled') {
    html = 'Optimization cancelled. The current candidate is unchanged.';
  } else {
    html = `<strong>Optimization failed:</strong> ${escapeHtml(r.reasons.join('. '))}`;
  }
  els.status.innerHTML = html;
}

function renderTable(fileItem) {
  const r = fileItem.optimizer && fileItem.optimizer.result;
  const rows = r ? r.trials : [];
  els.candidates.hidden = rows.length === 0;
  const recommended = r && r.best ? r.best.quality : null;
  els.table.innerHTML = rows.map(t => {
    const reason = t.reasons.length ? escapeHtml(t.reasons[0]) : '';
    const mark = t.quality === recommended ? ' (recommended)' : '';
    return `<tr data-status="${t.status}"${t.quality === recommended ? ' class="recommended"' : ''}>
      <td>${t.quality}${mark}</td>
      <td>${formatBytes(t.finalBytes)}</td>
      <td>${t.savedPct.toFixed(1)}%</td>
      <td>${fmtScore(t.full)}</td>
      <td>${typeof t.colourShift === 'number' ? t.colourShift.toFixed(2) : '–'}</td>
      <td>${t.status}${reason ? `: ${reason}` : ''}</td>
      <td><button type="button" class="opt-view-btn" data-quality="${t.quality}" aria-label="View quality ${t.quality}">View</button></td>
    </tr>`;
  }).join('');
}

// Called by the wizard for the image on screen.
export function renderOptimizer(fileItem) {
  if (!fileItem) return;
  const policy = policyFor(fileItem);
  if (document.activeElement && !els.settings.contains(document.activeElement)) {
    writeForm(policy, fileItem.optimizerPolicy);
  }
  els.summary.textContent = describePolicy(policy);
  const running = (fileItem.optimizer && fileItem.optimizer.status === 'optimizing') || !!fileItem.batchQueued;
  els.button.disabled = running;
  // Locked so a stray drag cannot cancel the run. Cancel unlocks it.
  const optimizing = !!fileItem.optimizer && fileItem.optimizer.status === 'optimizing';
  qualitySlider.disabled = optimizing;
  qualitySlider.title = optimizing ? 'Cancel the optimization to change the quality' : '';
  els.cancel.hidden = !running;
  els.estimate.textContent = outputType(fileItem) === 'image/png'
    ? 'Lossless PNG: one check'
    : `${MODES[policy.mode].label}: ${formatEstimate(estimateSeconds(policy, megapixels(fileItem), undefined, encoderFor(fileItem)))}`;
  els.group.dataset.status = fileItem.optimizer ? fileItem.optimizer.status : 'none';
  renderStatus(fileItem);
  renderTable(fileItem);
}
