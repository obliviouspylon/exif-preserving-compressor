// ---------------------------------
// OPTIMIZER SEARCH (Phase 2, O03)
// ---------------------------------
// Chooses which JPEG qualities to test and picks the recommendation. Pure
// logic over a runner with the trials.js interface:
//   encode(q) -> trial    preview(trial) -> trial    full(trial) -> trial
// so the unit tests drive it with a synthetic encoder and metric.
//
// Fast and Balanced (spec 2.3, default search, with calibration):
//   1. Test the user's current quality and the policy's highest quality.
//   2. Fully check the current quality. Its preview minus its full score is
//      this image's preview offset; the 1024 px preview is optimistic.
//   3. Binary search for the lowest quality whose preview reaches the
//      minimum plus the offset plus PREVIEW_MARGIN. A quality rejected for
//      too little saving caps the search: higher qualities are larger.
//   4. Fully check the lowest passing quality, or else the highest one just
//      inside the margin. Each full check can raise the offset, which moves
//      the search. Repeat while the budgets last.
//   The result is "best verified among tested candidates", never a proven
//   optimum: score and size are only nearly monotonic in quality.
// Thorough: every legal quality, lowest first. Each one that saves enough is
//   fully checked, with no preview pruning. Once a qualifying result exists,
//   a later trial strictly larger than it is size-pruned: it cannot be the
//   smallest. The search is complete only if every quality was covered with
//   no failure.
//
// Budgets count distinct qualities tested and fully checked in this run, so
// a result does not depend on what an earlier run left in the cache.

import { MODES, CANCELLED, savingsFailure } from './policy.js';

// SSIMULACRA 2 points added to the minimum plus the measured offset when
// steering on the preview score. The offset varies by about 0.5 points
// across qualities on the sample photo; the margin covers that.
export const PREVIEW_MARGIN = 1;

export const OUTCOME_LABELS = {
  complete: 'Smallest qualifying result across the tested quality range',
  bestVerified: 'Best verified among tested candidates',
  none: 'No qualifying result',
  noneVerified: 'Budget exhausted, none verified',
  cancelled: 'Optimization cancelled',
};

// Smallest final bytes, then higher full score, then higher quality, then
// candidate identity (spec 2.3 step 6).
export function isBetter(a, b) {
  if (!b) return true;
  if (a.finalBytes !== b.finalBytes) return a.finalBytes < b.finalBytes;
  const sa = a.full.ssimulacra2 ?? -Infinity;
  const sb = b.full.ssimulacra2 ?? -Infinity;
  if (sa !== sb) return sa > sb;
  if (a.quality !== b.quality) return a.quality > b.quality;
  return String(a.candidateIdentity) < String(b.candidateIdentity);
}

// Diagnostic row for one trial, without the Blob.
export function trialRow(t, extra = {}) {
  return {
    quality: t.quality,
    finalBytes: t.finalBytes,
    savedPct: t.savedPct,
    preview: t.preview ? t.preview.ssimulacra2 : null,
    full: t.full ? t.full.ssimulacra2 : null,
    colourShift: t.full ? t.full.colourShift : null,
    meanRgbError: t.full ? t.full.meanRgbError : null,
    formatOk: t.formatOk,
    qualified: t.qualified,
    status: t.qualified ? 'qualified' : t.full ? 'failed' : t.rejected ? 'rejected' : extra.pruned ? 'size-pruned' : 'not fully checked',
    reasons: [...t.reasons],
    candidateIdentity: t.candidateIdentity,
    ...extra,
  };
}

// runner: trials.js interface. policy: validated. Options:
//   startQuality  the user's current quality
//   onProgress    called with { stage, quality, tested, fullyChecked, best }
//   now           clock, for the time limit (tests pass a fake)
//   gate          awaited before each encode and each score; a batch run
//                 uses it to wait while paused or while the image on screen
//                 needs the CPU (O05). Waiting does not count as run time.
export async function runSearch(runner, policy, { startQuality = null, onProgress = () => {}, now = () => performance.now(), gate = null } = {}) {
  const mode = MODES[policy.mode];
  let t0 = now();
  // Time spent waiting at the gate is added back, so a paused run does not
  // hit its time limit.
  const wait = async () => {
    if (!gate) return;
    const before = now();
    await gate();
    t0 += now() - before;
  };
  const trials = new Map();     // quality -> trial, this run only
  const fullyChecked = new Set();
  const pruned = new Set();     // Thorough: size-pruned qualities
  let best = null;
  let stopReason = null;        // 'encode budget', 'full-check budget', 'time limit'
  let failed = false;           // an error made coverage uncertain

  const progress = (stage, quality) => onProgress({
    stage, quality, tested: trials.size, fullyChecked: fullyChecked.size,
    best: best ? trialRow(best) : null, elapsedMs: now() - t0,
  });
  const outOfTime = () => now() - t0 > policy.maxElapsedMs;
  const canEncode = q => {
    if (trials.has(q)) return true;
    if (trials.size >= mode.maxEncodes) { stopReason = stopReason || 'encode budget'; return false; }
    if (outOfTime()) { stopReason = 'time limit'; return false; }
    return true;
  };
  const canFull = t => {
    if (fullyChecked.has(t.quality) || t.full) return true;
    if (fullyChecked.size >= mode.maxFullChecks) { stopReason = stopReason || 'full-check budget'; return false; }
    if (outOfTime()) { stopReason = 'time limit'; return false; }
    return true;
  };

  async function encode(q) {
    if (trials.has(q)) return trials.get(q);
    await wait();
    progress('encode', q);
    const t = await runner.encode(q);
    trials.set(q, t);
    return t;
  }
  async function preview(t) {
    if (t.rejected || t.preview) return t;
    await wait();
    progress('preview', t.quality);
    return runner.preview(t);
  }
  async function full(t) {
    if (t.rejected && !t.full) return t;
    if (!t.full) {
      await wait();
      progress('full', t.quality);
    }
    await runner.full(t);
    fullyChecked.add(t.quality);
    if (t.qualified && isBetter(t, best)) best = t;
    if (t.full === null && t.rejected) failed = failed || t.reasons.some(r => /Scoring failed/.test(r));
    return t;
  }

  const lo = policy.minQuality;
  const hi = policy.maxQuality;
  try {
    if (policy.mode === 'thorough') {
      for (let q = lo; q <= hi; q++) {
        if (!canEncode(q)) break;
        const t = await encode(q);
        if (t.rejected) continue;
        if (best && t.finalBytes > best.finalBytes) {
          pruned.add(q);
          continue;
        }
        if (!canFull(t)) break;
        await full(t);
      }
    } else {
      await balancedSearch();
    }
  } catch (err) {
    if (err.message === CANCELLED) {
      return finish('cancelled', [OUTCOME_LABELS.cancelled]);
    }
    failed = true;
    return finish('error', [err.message || String(err)]);
  }

  async function balancedSearch() {
    // How far this image's preview score runs above its full score. The
    // preview downsample averages out JPEG blocking, so it is optimistic:
    // by about 7 points on the sample photo at qualities 63 to 82.
    let offset = 0;
    const target = () => policy.minScore + offset + PREVIEW_MARGIN;
    const scored = () => [...trials.values()].filter(t => !t.rejected && t.preview);
    // Failed on its full score, or (unchecked) previewed below the target.
    const fails = t => (t.full ? !t.qualified : t.preview.ssimulacra2 < target());
    // Too large to save enough: higher qualities are larger still.
    const ceiling = () => Math.min(hi + 1, ...[...trials.values()]
      .filter(t => t.formatOk && savingsFailure(t.originalBytes, t.finalBytes, policy))
      .map(t => t.quality));
    const calibrate = t => {
      if (t.full && typeof t.full.ssimulacra2 === 'number') {
        offset = Math.max(offset, t.preview.ssimulacra2 - t.full.ssimulacra2);
      }
    };
    const probe = async q => preview(await encode(q));

    // 1. The user's current quality and the highest quality.
    const first = [];
    if (Number.isInteger(startQuality) && startQuality >= lo && startQuality <= hi) first.push(startQuality);
    if (!first.includes(hi)) first.push(hi);
    for (const q of first) {
      if (!canEncode(q)) return;
      await probe(q);
    }

    // 2. Calibrate on the first of them that saves enough. It is also the
    // fallback recommendation if it qualifies.
    const calib = first.map(q => trials.get(q)).find(t => !t.rejected && t.preview);
    if (calib) {
      if (!canFull(calib)) return;
      await full(calib);
      calibrate(calib);
    }

    // 3. Binary search on the calibrated preview target, then fully check
    // the best prospect, recalibrate, and repeat while the budget lasts.
    for (;;) {
      const cap = Math.min(ceiling(), best ? best.quality : hi + 1);
      const top = Math.min(cap, ...scored().filter(t => !fails(t)).map(t => t.quality));
      const low = Math.max(lo - 1, ...scored().filter(t => t.quality < top && fails(t)).map(t => t.quality));
      if (low + 1 < top && canEncode(Math.floor((low + top) / 2))) {
        await probe(Math.floor((low + top) / 2));
        continue;
      }
      // Next full check: the lowest unchecked quality that previews at the
      // target, else the highest one inside the margin below the target.
      const open = scored().filter(t => !t.full && t.quality < cap);
      const passes = open.filter(t => !fails(t)).sort((x, y) => x.quality - y.quality);
      const nearMiss = open.filter(t => fails(t) && t.preview.ssimulacra2 >= policy.minScore + offset)
        .sort((x, y) => y.quality - x.quality);
      // With nothing qualified yet, the highest tested quality is the last
      // chance: check it before reporting "none".
      const highest = scored().sort((x, y) => y.quality - x.quality)[0];
      const lastChance = !best && highest && !highest.full && highest.quality < cap ? highest : null;
      const next = passes[0] || nearMiss[0] || lastChance;
      if (!next || !canFull(next)) return;
      await full(next);
      calibrate(next);
    }
  }

  function finish(status, reasons = []) {
    const rows = [...trials.values()].sort((a, b) => a.quality - b.quality)
      .map(t => trialRow(t, { pruned: pruned.has(t.quality) }));
    const covered = policy.mode === 'thorough' && trials.size === hi - lo + 1 && !failed && !stopReason;
    return {
      status,
      complete: status !== 'cancelled' && status !== 'error' && covered,
      mode: policy.mode,
      testedSettings: rows.map(r => r.quality),
      fullyCheckedSettings: [...fullyChecked].sort((a, b) => a - b),
      best: status === 'recommended' ? best : null,
      trials: rows,
      stopReason,
      reasons,
      elapsedMs: now() - t0,
    };
  }

  if (best) {
    const covered = policy.mode === 'thorough' && trials.size === hi - lo + 1 && !failed && !stopReason;
    return finish('recommended', [covered ? OUTCOME_LABELS.complete : OUTCOME_LABELS.bestVerified]);
  }
  if (stopReason) {
    // Untested qualities might have qualified: not the same as "none".
    return finish('budget-exhausted', [`${OUTCOME_LABELS.noneVerified} (${stopReason})`]);
  }
  const why = [...trials.values()].flatMap(t => t.reasons);
  const unique = [...new Set(why)].slice(0, 3);
  return finish('no-qualifying-result', [OUTCOME_LABELS.none, ...unique]);
}

// ---- running-time estimate ----
// Seconds per megapixel from the V08 benchmark at 24 MP on an i7-1165G7
// (docs/phase1/v08-release.md). A full check is two decodes, the pixel
// statistics, SSIMULACRA 2 and SSIM. Other browsers use the Chromium rates.
// Firefox from the O06 optimizer benchmark (Firefox 162): whole optimizer
// runs took within 10% of Chromium's, so the V08 Firefox rates (3 to 4
// times slower) overstated the time. See docs/phase2/o06-release.md.
export const RATES = {
  chromium: { encode: 0.014, preview: 0.055, full: 0.44 },
  firefox: { encode: 0.016, preview: 0.06, full: 0.46 },
};

export function engineFromUserAgent(ua = (globalThis.navigator && navigator.userAgent) || '') {
  return /Firefox\//.test(ua) ? 'firefox' : 'chromium';
}

// The budget gives the most trials; the fewest is one full check. Thorough
// encodes every quality and fully checks between one and all of them.
export function estimateSeconds(policy, megapixels, engine = engineFromUserAgent()) {
  const r = RATES[engine] || RATES.chromium;
  const n = policy.maxQuality - policy.minQuality + 1;
  const mode = MODES[policy.mode];
  const encodes = Math.min(mode.maxEncodes, n);
  const previews = policy.mode === 'thorough' ? 0 : encodes;
  const fullHigh = Math.min(mode.maxFullChecks, encodes);
  const fixed = megapixels * (encodes * r.encode + previews * r.preview);
  return { low: fixed + megapixels * r.full, high: fixed + megapixels * fullHigh * r.full, encodes, fullChecks: fullHigh };
}

export function formatEstimate({ low, high }) {
  const fmt = s => (s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`);
  return fmt(low) === fmt(high) ? `about ${fmt(high)}` : `about ${fmt(low)} to ${fmt(high)}`;
}
