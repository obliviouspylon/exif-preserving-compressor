// ---------------------------------
// OPTIMIZER TRIAL RUNNER (Phase 2, O02)
// ---------------------------------
// Tests one JPEG quality for one image on real bytes. A PNG gets one lossless
// oxipng trial instead; its level comes from the mode, not the quality. A PNG
// the user chose to convert (PL02) is searched like a JPEG, in its new format.
//   encode   the app's own compression worker, metadata spliced back, so the
//            bytes are exactly what a manual encode at that quality gives.
//            Then the format and metadata check and the savings floors, which
//            reject a candidate before any scoring (spec 2.3 step 2).
//   preview  SSIMULACRA 2 on a 1024 px downsample, to steer the search only.
//   full     SSIMULACRA 2 and pixel statistics on the full arrays. Only a full
//            trial can qualify (policy.qualifyTrial), and only it measures the
//            colour shift.
//
// Metadata changes (Phase 4 M05) are part of every trial's bytes, so its size
// is the real one. ExifTool writes them once, into the first encoded photo.
// Every other JPEG trial takes that photo's checked metadata blocks, which
// costs no server call. finish() has ExifTool check the winner itself.
//
// Scoring runs in the optimizer's own analysis worker, so it never cancels or
// delays the comparison of the image on screen (docs/phase2/o01-audit.md).
//
// Trials are cached by original identity, encoder identity, format, quality
// and metadata, never by file name. The cache keeps every trial record but
// only the most recent MAX_BLOBS candidate files; a trial whose file was
// evicted must be encoded again before anyone can approve it.

import { runWorkerTask, cancelWorkerTask } from '../worker-client.js';
import { ensureDigest } from '../report.js';
import { isTooLarge, canvasAreaLimit, TOO_LARGE_MESSAGE } from '../canvas-limit.js';
import {
  CANCELLED, encoderIdentity, PREVIEW_EDGE, pngSkipReason, savings, savingsFailure, qualifyTrial,
} from './policy.js';
import { formatFailure } from './format-check.js';
import { OXIPNG_VERSION, DEFAULT_LEVEL, THOROUGH_LEVEL } from '../png/lossless.js';
import { outputType, backgroundRgb } from '../output-format.js';
import { applyPlan, checkPlan } from '../metadata/write.js';
import { isEmptyPlan, planKey } from '../metadata/plan.js';
import { replaceHeader } from '../jpeg/extra-data.js';

export { CANCELLED };

const MAX_BLOBS = 4;
const MAX_RECORDS = 200;

// ---- cache ----
const trialCache = new Map(); // key -> trial record
const blobOrder = [];         // keys whose blob is held, oldest first
// A trial's file with spliced metadata -> { raw, tags }: the file before the
// changes and the tags written, for the winner's check. Goes with the file.
const spliced = new WeakMap();

function remember(trial) {
  trialCache.delete(trial.key);
  trialCache.set(trial.key, trial);
  while (trialCache.size > MAX_RECORDS) trialCache.delete(trialCache.keys().next().value);
  touchBlob(trial);
}

function touchBlob(trial) {
  const at = blobOrder.indexOf(trial.key);
  if (at !== -1) blobOrder.splice(at, 1);
  if (!trial.blob) return;
  blobOrder.push(trial.key);
  while (blobOrder.length > MAX_BLOBS) {
    const old = trialCache.get(blobOrder.shift());
    if (old && old !== trial) {
      old.blob = null;
      old.evicted = true;
    }
  }
}

// Test hook.
export function trialCacheState() {
  return { records: trialCache.size, blobs: blobOrder.length };
}

// ---- analysis worker for the optimizer ----
class AnalysisClient {
  constructor() {
    this.pending = new Map();
    this.nextId = 1;
    this.start();
  }

  start() {
    this.worker = new Worker(new URL('../analysis-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => {
      const msg = e.data;
      if (msg.type !== 'result') return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.resolve(msg);
    };
    this.worker.onerror = e => this.failAll(new Error(e.message || 'Optimizer analysis worker failed'));
  }

  request(msg) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'analyze', id, ...msg });
    });
  }

  // A full pass is one long loop; terminating the worker is the only way to
  // stop it.
  failAll(err) {
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.start();
  }

  dispose() {
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(new Error(CANCELLED));
    this.pending.clear();
  }
}

// ---- runner ----
// fileItem: the app's per-file object (fileObj, size, type, originalSegments,
// pngInfo, dimensions, quality). policy: a validated optimizer policy.
export async function createTrialRunner(fileItem, policy, { encoder: jpegEncoder = encoderIdentity() } = {}) {
  if (isTooLarge(fileItem)) throw new Error(TOO_LARGE_MESSAGE);
  const outType = outputType(fileItem);
  const lossless = outType === 'image/png';
  const headerSkip = fileItem.type === 'image/png' ? pngSkipReason(fileItem.pngInfo) : null;
  if (headerSkip) throw new Error(headerSkip); // before reading any pixels
  const pngLevel = lossless ? (policy.mode === 'thorough' ? THOROUGH_LEVEL : DEFAULT_LEVEL) : null;
  // A conversion's bytes depend on the target and the background colour.
  const convert = fileItem.convert || null;
  const flatten = backgroundRgb(fileItem);
  const encoder = lossless
    ? `oxipng|${OXIPNG_VERSION}|level ${pngLevel}`
    : convert ? `${jpegEncoder}|convert ${outType}|background ${convert.background || 'none'}` : jpegEncoder;

  const original = fileItem.fileObj;
  const originalBuffer = await original.arrayBuffer();
  const originalIdentity = await ensureDigest(original);
  // The metadata spliced into each candidate: JPEG { marker, data } or PNG
  // { type, data } from the upload's extract_metadata step.
  const segmentsKey = (fileItem.originalSegments || [])
    .map(seg => `${seg.marker ?? seg.type}:${seg.data ? seg.data.byteLength : 0}`).join(',');
  const d = fileItem.dimensions;
  const area = d ? d.width * d.height : 0;
  const plan = isEmptyPlan(fileItem.metadataPlan) ? null : fileItem.metadataPlan;
  const planPart = plan ? `|plan:${planKey(plan)}` : '';
  const serverCalls = new AbortController();
  let reference = null; // { bytes, metadata } of the first written photo
  const analysis = new AnalysisClient();
  let cancelled = false;
  let encodeTaskId = null;
  const stats = { encodes: 0, previews: 0, fullChecks: 0 };

  const check = () => {
    if (cancelled) throw new Error(CANCELLED);
  };

  // The cache outlives a run, but the savings floors and score thresholds
  // belong to this run's policy. A cached trial keeps only the failures that
  // do not depend on the policy (fixedReasons) and is judged again here.
  function judge(trial) {
    const saveFail = savingsFailure(trial.originalBytes, trial.finalBytes, policy);
    trial.reasons = [...trial.fixedReasons, saveFail].filter(Boolean);
    trial.rejected = trial.fixedReasons.length > 0 || !!saveFail;
    trial.qualified = false;
    if (trial.full && !trial.rejected) {
      const q = qualifyTrial(trial, policy);
      trial.qualified = q.qualified;
      trial.reasons.push(...q.reasons);
    }
    return trial;
  }

  const keyFor = quality =>
    `${originalIdentity}|${encoder}|${outType}|q${quality}|meta:${segmentsKey}${planPart}`;

  async function withPlan(raw) {
    if (!plan) return raw;
    if (reference && raw.type === 'image/jpeg') {
      if (!Object.keys(reference.metadata.tags).length) {
        const same = new Blob([raw], { type: raw.type });
        same.metadata = reference.metadata;
        return same;
      }
      const out = new Blob([replaceHeader(new Uint8Array(await raw.arrayBuffer()), reference.bytes)], { type: raw.type });
      spliced.set(out, { raw, tags: reference.metadata.tags });
      return out;
    }
    let written;
    try {
      written = await applyPlan(raw, plan, { signal: serverCalls.signal });
    } catch (err) {
      if (cancelled) throw new Error(CANCELLED);
      throw new Error(`The metadata changes could not be written: ${err.message}`);
    }
    reference = { bytes: new Uint8Array(await written.arrayBuffer()), metadata: written.metadata };
    return written;
  }

  // ExifTool reads the recommended file itself before anyone sees it.
  async function finish(blob) {
    if (!plan || blob.metadata) return;
    const from = spliced.get(blob);
    try {
      blob.metadata = await checkPlan(from.raw, blob, plan, from.tags, { signal: serverCalls.signal });
    } catch (err) {
      if (cancelled) throw new Error(CANCELLED);
      throw new Error(`The metadata changes did not pass the check: ${[err.message, ...(err.problems || [])].join(' ')}`);
    }
  }

  async function encode(quality) {
    check();
    const key = keyFor(quality);
    const cached = trialCache.get(key);
    if (cached && cached.blob) {
      touchBlob(cached);
      return judge(cached);
    }
    const t0 = performance.now();
    let raw;
    try {
      raw = await runWorkerTask('compress', {
        file: original, quality, originalSegments: fileItem.originalSegments, type: outType,
        sourceType: fileItem.type, convert, pngLevel,
      }, id => { encodeTaskId = id; });
    } catch (err) {
      // The compression worker reports its own message for a cancelled task.
      if (cancelled) throw new Error(CANCELLED);
      throw err;
    } finally {
      encodeTaskId = null;
    }
    check();
    stats.encodes++;
    const encodeMs = performance.now() - t0;
    // The original's metadata must all be there before any change is made.
    const formatFail = formatFailure(originalBuffer, await raw.arrayBuffer(), outType);
    const blob = formatFail ? raw : await withPlan(raw);
    check();
    const trial = {
      key, quality, type: outType, encoder,
      originalIdentity, candidateIdentity: await ensureDigest(blob),
      originalBytes: fileItem.size, finalBytes: blob.size, ...savings(fileItem.size, blob.size),
      blob, evicted: false,
      formatOk: !formatFail,
      // Rejected before scoring: wrong format, missing metadata or too little
      // saving. Kept with its reason as diagnostic evidence. judge() sets
      // rejected, reasons and qualified.
      fixedReasons: formatFail ? [formatFail] : [],
      rejected: false, reasons: [],
      preview: null, full: null, qualified: false,
      timings: { encode: encodeMs },
    };
    remember(trial);
    return judge(trial);
  }

  function analyze(trial, scope) {
    return analysis.request({
      // A flattened conversion is scored against the original flattened
      // onto the same colour.
      originalKey: `opt:${originalIdentity}${flatten ? `|flatten:${flatten.join(',')}` : ''}`,
      flatten,
      candidateKey: trial.key,
      original,
      candidate: trial.blob,
      area,
      areaLimit: canvasAreaLimit(),
      scope,
      previewEdge: PREVIEW_EDGE,
      stats: scope === 'full',
    });
  }

  function applyFailure(trial, res) {
    const reason = res.status === 'not-comparable'
      ? `Output size differs: ${res.reason}`
      : `Scoring failed: ${res.reason || res.status}`;
    if (res.status === 'not-comparable') trial.formatOk = false;
    trial.fixedReasons.push(reason);
    trial.reasons.push(reason);
    trial.rejected = true;
  }

  // The search tests up to 8 qualities and can come back to one whose file
  // the cache has dropped. Encoding it again gives the same bytes.
  async function restoreFile(trial) {
    if (trial.blob) return;
    const again = await encode(trial.quality);
    if (again === trial) return;
    if (again.candidateIdentity !== trial.candidateIdentity) {
      throw new Error('Encoding the candidate again gave different bytes');
    }
    trial.blob = again.blob;
    trial.evicted = false;
    remember(trial);
  }

  async function preview(trial) {
    check();
    if (trial.rejected || trial.preview) return trial;
    await restoreFile(trial);
    const res = await analyze(trial, 'preview');
    check();
    stats.previews++;
    if (res.status !== 'ready') {
      applyFailure(trial, res);
      return trial;
    }
    trial.preview = {
      scope: res.score.scope,
      ssimulacra2: res.score.ssimulacra2.score,
      ssim: res.score.ssim.ssimRaw,
      measuredWidth: res.score.measuredWidth,
      measuredHeight: res.score.measuredHeight,
    };
    trial.timings.preview = res.timings;
    return trial;
  }

  async function full(trial) {
    check();
    if (trial.rejected || trial.full) return trial;
    await restoreFile(trial);
    const res = await analyze(trial, 'full');
    check();
    stats.fullChecks++;
    if (res.status !== 'ready') {
      applyFailure(trial, res);
      return trial;
    }
    const s = res.stats;
    trial.full = {
      scope: res.score.scope,
      ssimulacra2: res.score.ssimulacra2.score,
      ssimulacra2Unavailable: res.score.ssimulacra2.unavailable || null,
      ssim: res.score.ssim.ssimRaw,
      colourShift: s.colourShift,
      meanRgbError: s.meanAbsError,
      maxError: s.maxError,
      identical: s.identical,
      hasAlpha: s.hasAlpha,
    };
    trial.warnings = res.warnings || [];
    trial.timings.full = res.timings;
    return judge(trial);
  }

  function cancel() {
    cancelled = true;
    serverCalls.abort();
    if (encodeTaskId !== null) cancelWorkerTask(encodeTaskId);
    analysis.dispose();
  }

  return {
    encoder, originalIdentity, stats,
    encode, preview, full, finish, cancel,
    dispose: () => analysis.dispose(),
  };
}
