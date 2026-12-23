// ---------------------------------
// COMPARISON ANALYSIS SCHEDULER
// ---------------------------------
// Runs the analysis worker for the candidate on screen. Every candidate gets
// a key, `${file id}:${generation}`, and each result is stored only if its
// key still matches the file's current candidate. A result for an older
// candidate is discarded, so a stale score is never shown as current
// (spec 1.0 item 2).
//
// Each candidate is scored in two passes (spec 1.7.1):
// 1. preview: scores on a downsample to PREVIEW_EDGE px, statistics on the full
//    pixels. Runs as soon as the candidate appears.
// 2. full: scores on the full pixels, after SETTLE_MS with no newer candidate.
//    The scores are SSIMULACRA 2 (primary) and SSIM: preview and full are
//    { scope, measuredWidth, measuredHeight, ssimulacra2, ssim }.
//    Images no larger than PREVIEW_EDGE get the full score in pass 1.
//
// fileItem.analysis = {
//   key, stale, status, reason, unavailable, width, height,
//   stats, preview, full, diff, warnings, timings
// }
// diff: { data: Uint8Array, width, height }, the raw difference map from the
//       preview pass. Kept only for the image on screen.
// status: 'pending'     waiting for the first pass
//         'scoring'     preview score shown, full score running
//         'ready'       full-resolution score available
//         'unavailable' no score: unsupported, too-large or not-comparable
//         'error'       the analysis failed
// stale:  the quality changed and a new candidate is being encoded. The
//         values describe the previous candidate.
import { canvasAreaLimit, isTooLarge, TOO_LARGE_MESSAGE } from './canvas-limit.js';
import { backgroundRgb } from './output-format.js';

export const PREVIEW_EDGE = 1600;
export const SETTLE_MS = 400;

let worker = null;
let canDecode = null;
let nextJobId = 1;
let running = null; // { id, job }
let activeFile = null; // the image on screen; only its work runs
const queue = [];   // jobs waiting, at most one per key and kind
const listeners = new Set();

function startWorker() {
  worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = e => {
    const msg = e.data;
    if (msg.type === 'ready') {
      canDecode = msg.canDecode;
      return;
    }
    if (msg.type !== 'result' || !running || running.id !== msg.id) return;
    const { job } = running;
    running = null;
    applyResult(job, msg);
    pump();
  };
  worker.onerror = e => {
    console.error('Analysis worker error:', e.message);
    if (running) {
      const { job } = running;
      running = null;
      applyResult(job, { status: 'error', reason: e.message || 'Analysis worker failed', warnings: [] });
    }
    restartWorker();
    pump();
  };
}

// A full pass is one long synchronous loop, so terminating the worker is the
// only way to stop it. The decoded-pixel caches are lost with it, so a
// preview pass, which is short, is left to finish instead.
function restartWorker() {
  if (worker) worker.terminate();
  running = null;
  startWorker();
}

export function candidateKey(fileItem) {
  return `${fileItem.id}:${fileItem.generation}`;
}

export function onAnalysisChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(fileItem) {
  for (const fn of listeners) fn(fileItem);
}

function isCurrent(job) {
  const a = job.fileItem.analysis;
  return !!a && a.key === job.key && !a.stale && job.fileItem.compressedBlob === job.blob;
}

function applyResult(job, msg) {
  if (!isCurrent(job)) return; // stale: a newer candidate replaced it
  const { fileItem } = job;
  const a = fileItem.analysis;
  if (msg.timings) a.timings = { ...a.timings, [job.kind]: msg.timings };
  a.warnings = msg.warnings || [];

  if (msg.status === 'ready') {
    a.width = msg.width;
    a.height = msg.height;
    a.reason = null;
    if (msg.stats) a.stats = msg.stats;
    if (msg.diff) a.diff = { data: msg.diff, width: msg.width, height: msg.height };
    if (msg.score.scope === 'full') {
      a.full = msg.score;
      a.status = 'ready';
    } else if (a.full) {
      // A preview pass that ran again only to rebuild the difference map
      // keeps the full score it already has.
      a.preview = msg.score;
    } else {
      a.preview = msg.score;
      a.status = 'scoring';
      // Full pass once the quality has settled.
      clearTimeout(a.settleTimer);
      a.settleTimer = setTimeout(() => {
        if (isCurrent(job) && (job.fileItem === activeFile || job.fileItem.awaitingScore)) submit({ ...job, kind: 'full' });
      }, SETTLE_MS);
    }
  } else if (msg.status === 'error') {
    a.status = 'error';
    a.reason = msg.reason;
  } else {
    // unsupported, too-large, not-comparable: an explicit status, no score.
    a.status = 'unavailable';
    a.unavailable = msg.status;
    a.reason = msg.reason;
  }
  emit(fileItem);
}

function post(job) {
  const id = nextJobId++;
  running = { id, job };
  const { fileItem } = job;
  const d = fileItem.dimensions;
  const flatten = backgroundRgb(fileItem);
  worker.postMessage({
    type: 'analyze',
    id,
    originalKey: flatten ? `${fileItem.id}|flatten:${flatten.join(',')}` : String(fileItem.id),
    flatten,
    candidateKey: job.key,
    original: fileItem.fileObj,
    candidate: job.blob,
    area: d ? d.width * d.height : 0,
    areaLimit: canvasAreaLimit(),
    scope: job.kind,
    previewEdge: PREVIEW_EDGE,
    stats: job.kind === 'preview',
    diff: job.kind === 'preview',
  });
}

function pump() {
  if (running) return;
  while (queue.length) {
    const job = queue.shift();
    if (isCurrent(job)) {
      post(job);
      return;
    }
  }
}

function submit(job) {
  // Latest only: drop queued work for older candidates and for other images.
  for (let i = queue.length - 1; i >= 0; i--) {
    const q = queue[i];
    const otherImage = q.fileItem !== job.fileItem && !q.fileItem.awaitingScore;
    if (!isCurrent(q) || otherImage || (q.key === job.key && q.kind === job.kind)) queue.splice(i, 1);
  }
  // The image on screen comes first: stop another image's full pass. That
  // image keeps its preview score and resumes when shown again.
  // A full pass that Accept All Optimal waits for is not stopped.
  if (running && running.job.kind === 'full' && running.job.fileItem !== job.fileItem && !running.job.fileItem.awaitingScore) restartWorker();
  cancelStaleFullPass();
  queue.push(job);
  pump();
}

function cancelStaleFullPass() {
  if (running && running.job.kind === 'full' && !isCurrent(running.job)) restartWorker();
}

// Called when a candidate is shown for the current image. Reuses a matching
// result for the same candidate.
export function analyzeCandidate(fileItem, blob, { background = false } = {}) {
  if (!worker) startWorker();
  if (!background) setActiveFile(fileItem);
  analyzeKey(fileItem, blob);
}

function setActiveFile(fileItem) {
  // Difference maps are one byte per pixel: keep only the one on screen.
  if (activeFile && activeFile !== fileItem && activeFile.analysis) activeFile.analysis.diff = null;
  activeFile = fileItem;
}

function analyzeKey(fileItem, blob) {
  const key = candidateKey(fileItem);
  if (fileItem.analysis && fileItem.analysis.key === key && !fileItem.analysis.stale) {
    const a = fileItem.analysis;
    // A full pass that was dropped while the user looked at another image
    // restarts from the preview result.
    // So does a difference map dropped when the image left the screen.
    if (!a.diff && fileItem === activeFile && (a.status === 'scoring' || a.status === 'ready') && blob) {
      submit({ fileItem, blob, key, kind: 'preview' });
    } else if (a.status === 'scoring' && blob) {
      submit({ fileItem, blob, key, kind: 'full' });
    }
    emit(fileItem);
    return;
  }
  if (fileItem.analysis) clearTimeout(fileItem.analysis.settleTimer);
  fileItem.analysis = {
    key, stale: false, status: 'pending', reason: null, unavailable: null,
    stats: null, preview: null, full: null, diff: null, warnings: [], timings: {},
  };
  if (isTooLarge(fileItem)) {
    fileItem.analysis.status = 'unavailable';
    fileItem.analysis.unavailable = 'too-large';
    fileItem.analysis.reason = TOO_LARGE_MESSAGE;
    emit(fileItem);
    return;
  }
  emit(fileItem);
  submit({ fileItem, blob, key, kind: 'preview' });
}

// Takes over the full-resolution score the optimizer measured on exactly these
// bytes, with the same worker code. The difference map is made when the photo
// is shown.
export function adoptScore(fileItem, { score, stats, width, height, warnings, timings }) {
  if (fileItem.analysis) clearTimeout(fileItem.analysis.settleTimer);
  fileItem.analysis = {
    key: candidateKey(fileItem), stale: false, status: 'ready', reason: null, unavailable: null,
    width, height, stats, preview: null, full: score, diff: null, warnings: [...warnings], timings: { full: timings },
  };
  emit(fileItem);
}

// Records that compression failed, so there is no candidate and no score.
// Replaces any earlier analysis of this file.
export function recordCompressionFailure(fileItem, reason) {
  if (fileItem.analysis) clearTimeout(fileItem.analysis.settleTimer);
  fileItem.analysis = {
    key: candidateKey(fileItem), stale: false, status: 'unavailable', reason,
    unavailable: 'no-candidate', stats: null, preview: null, full: null, diff: null, warnings: [], timings: {},
  };
  emit(fileItem);
}

const FINAL = ['ready', 'unavailable', 'error'];

// Scores a candidate that is not on screen and resolves with its final
// analysis: a full-resolution score, or the reason there is none. It also
// resolves when the candidate changes meanwhile, so check approvalState()
// afterwards. Accept All Optimal uses it. Its passes are not stopped by work for the image on
// screen, which waits behind them instead.
export function waitForFinalResult(fileItem, blob) {
  return new Promise(resolve => {
    const key = candidateKey(fileItem);
    const isFinal = () => {
      const a = fileItem.analysis;
      // Another candidate took its place, so this one gets no result.
      if (candidateKey(fileItem) !== key || a?.stale) return true;
      return !!a && a.key === key && FINAL.includes(a.status);
    };
    const finish = () => {
      off();
      fileItem.awaitingScore = false;
      // Keep difference maps only for the image on screen.
      if (fileItem !== activeFile && fileItem.analysis) fileItem.analysis.diff = null;
      resolve(fileItem.analysis);
    };
    const off = onAnalysisChange(f => {
      if (f === fileItem && isFinal()) finish();
    });
    fileItem.awaitingScore = true;
    if (!worker) startWorker();
    analyzeKey(fileItem, blob);
    if (isFinal()) finish();
  });
}

// The quality changed: the shown values belong to the previous candidate
// until the new one is analysed. A running full pass for it is stopped.
export function markStale(fileItem) {
  const a = fileItem.analysis;
  if (!a || a.stale) return;
  a.stale = true;
  clearTimeout(a.settleTimer);
  cancelStaleFullPass();
  emit(fileItem);
}

// Can the user approve the compressed candidate now? Only with a
// full-resolution score for the current candidate, or with an explicit
// reason why there can be none (owner decision 2026-12-18).
export function approvalState(fileItem) {
  const a = fileItem.analysis;
  if (a && a.unavailable === 'no-candidate') return { allowed: false, label: 'No compressed file' };
  if (!fileItem.compressedBlob && !(a && a.unavailable === 'too-large')) return { allowed: false, label: 'Compressing…' };
  if (!a || a.stale || a.status === 'pending' || a.status === 'scoring') return { allowed: false, label: 'Scoring…' };
  if (a.unavailable === 'too-large') return { allowed: false, label: TOO_LARGE_MESSAGE };
  if (a.status === 'ready') return { allowed: true, label: null };
  return { allowed: true, label: 'No score', warning: a.reason };
}

// Test and diagnostics hook.
export function analysisState() {
  return { canDecode, running: running ? `${running.job.key}/${running.job.kind}` : null, queued: queue.map(j => `${j.key}/${j.kind}`) };
}
