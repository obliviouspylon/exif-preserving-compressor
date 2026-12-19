// ---------------------------------
// OPTIMIZER CONTROLLER (Phase 2, O03)
// ---------------------------------
// Runs one optimization for one image: a trial runner (trials.js) driven by
// the search (search.js). Returns at once with a cancel function; the result
// promise never rejects. A recommendation is only a result: nothing here
// changes fileItem.decision or approves anything.
//
// result: { runId, fileId, generation, policyRevision, encoder, status,
//   complete, best, trials, testedSettings, fullyCheckedSettings, reasons,
//   stopReason, elapsedMs }
// status: 'recommended' | 'no-qualifying-result' | 'budget-exhausted' |
//         'cancelled' | 'unsupported' | 'error'

import { validatePolicy, policyRevision, CANCELLED } from './policy.js';
import { createTrialRunner } from './trials.js';
import { runSearch, OUTCOME_LABELS } from './search.js';

let nextRunId = 1;

export function optimizeImage(fileItem, policy, { startQuality = fileItem.quality, onProgress = () => {}, allowAbove85 = false } = {}) {
  const base = {
    runId: nextRunId++,
    fileId: fileItem.id,
    generation: fileItem.generation,
    policyRevision: policyRevision(policy),
  };
  let runner = null;
  let cancelled = false;

  const empty = (status, reasons) => ({
    ...base, encoder: runner ? runner.encoder : null, status, complete: false, best: null,
    trials: [], testedSettings: [], fullyCheckedSettings: [], reasons, stopReason: null, elapsedMs: 0,
  });

  const promise = (async () => {
    const errors = validatePolicy(policy, { allowAbove85 });
    if (errors.length) return empty('error', errors);
    try {
      runner = await createTrialRunner(fileItem, policy);
    } catch (err) {
      // Size and PNG rules refuse the file before any encode.
      return empty(cancelled ? 'cancelled' : 'unsupported', [err.message]);
    }
    if (cancelled) {
      runner.dispose();
      return empty('cancelled', [OUTCOME_LABELS.cancelled]);
    }
    try {
      // PNG output is lossless and ignores the quality: one trial, fully
      // checked, decides it.
      const searchPolicy = fileItem.type === 'image/png'
        ? { ...policy, minQuality: policy.maxQuality, mode: 'thorough' }
        : policy;
      const result = await runSearch(runner, searchPolicy, { startQuality, onProgress });
      if (result.best && !result.best.blob) {
        // The cache let go of the winner's file: encode it again and accept
        // it only if the bytes are the same.
        const again = await runner.encode(result.best.quality);
        if (again.candidateIdentity !== result.best.candidateIdentity) {
          return { ...base, encoder: runner.encoder, ...result, status: 'error', best: null,
            reasons: ['The encoder gave different bytes for the recommended quality; nothing is recommended'] };
        }
        result.best = { ...result.best, blob: again.blob, evicted: false };
      }
      return { ...base, encoder: runner.encoder, ...result };
    } finally {
      runner.dispose();
    }
  })().catch(err => empty(err.message === CANCELLED ? 'cancelled' : 'error', [err.message || String(err)]));

  return {
    runId: base.runId,
    promise,
    cancel() {
      cancelled = true;
      if (runner) runner.cancel();
    },
  };
}
