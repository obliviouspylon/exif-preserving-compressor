// ---------------------------------
// COMPARISON ANALYSIS SCHEDULER
// ---------------------------------
// Runs the analysis worker for the candidate on screen. Every candidate gets
// a key, `${file id}:${generation}`, and each result is stored only if its
// key still matches the file's current candidate. A result for an older
// candidate is discarded, so a stale score is never shown as current
// (spec 1.0 item 2).
//
// fileItem.analysis = {
//   key, status: 'pending' | 'scoring' | 'ready' | 'unavailable' | 'error',
//   reason, width, height, stats, warnings, timings
// }
import { canvasAreaLimit, isTooLarge, TOO_LARGE_MESSAGE } from './canvas-limit.js';

let worker = null;
let canDecode = null;
let nextJobId = 1;
let running = null; // { id, job }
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

// Terminating the worker is the only way to stop a long synchronous pass.
// The decoded-pixel caches are lost with it.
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
}

function emit(fileItem) {
  for (const fn of listeners) fn(fileItem);
}

function isCurrent(job) {
  const a = job.fileItem.analysis;
  return !!a && a.key === job.key && job.fileItem.compressedBlob === job.blob;
}

function applyResult(job, msg) {
  if (!isCurrent(job)) return; // stale: a newer candidate replaced it
  const a = job.fileItem.analysis;
  if (msg.timings) a.timings = { ...a.timings, [job.kind]: msg.timings };
  if (msg.status === 'ready') {
    a.width = msg.width;
    a.height = msg.height;
    if (msg.stats) a.stats = msg.stats;
    a.status = 'ready';
    a.reason = null;
  } else if (msg.status === 'error') {
    a.status = 'error';
    a.reason = msg.reason;
  } else {
    // unsupported, too-large, not-comparable: an explicit status, no score.
    a.status = 'unavailable';
    a.unavailable = msg.status;
    a.reason = msg.reason;
  }
  a.warnings = msg.warnings || [];
  emit(job.fileItem);
}

function post(job) {
  const id = nextJobId++;
  running = { id, job };
  const { fileItem } = job;
  const d = fileItem.dimensions;
  worker.postMessage({
    type: 'analyze',
    id,
    originalKey: String(fileItem.id),
    candidateKey: job.key,
    original: fileItem.fileObj,
    candidate: job.blob,
    area: d ? d.width * d.height : 0,
    areaLimit: canvasAreaLimit(),
    scope: job.kind,
    stats: true,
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
  // Latest only: drop queued work for older candidates of any file.
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!isCurrent(queue[i]) || (queue[i].key === job.key && queue[i].kind === job.kind)) queue.splice(i, 1);
  }
  if (running && !isCurrent(running.job)) restartWorker();
  queue.push(job);
  pump();
}

// Called when a candidate is shown for the current image. Reuses a matching
// result for the same candidate.
export function analyzeCandidate(fileItem, blob) {
  if (!worker) startWorker();
  const key = candidateKey(fileItem);
  if (fileItem.analysis && fileItem.analysis.key === key) {
    emit(fileItem);
    return;
  }
  fileItem.analysis = { key, status: 'pending', reason: null, stats: null, warnings: [], timings: {} };
  if (isTooLarge(fileItem)) {
    fileItem.analysis.status = 'unavailable';
    fileItem.analysis.unavailable = 'too-large';
    fileItem.analysis.reason = TOO_LARGE_MESSAGE;
    emit(fileItem);
    return;
  }
  emit(fileItem);
  submit({ fileItem, blob, key, kind: 'full' });
}

// The candidate changed or went away (new quality, original accepted).
export function clearAnalysis(fileItem) {
  fileItem.analysis = null;
  emit(fileItem);
}

// Test and diagnostics hook.
export function analysisState() {
  return { canDecode, running: running ? running.job.key : null, queued: queue.map(j => `${j.key}/${j.kind}`) };
}
