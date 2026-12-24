// ---------------------------------
// OPTIMIZER SEARCH (Phase 2, O03)
// ---------------------------------
// Chooses which JPEG qualities to test and picks the recommendation. Pure
// logic over a runner with the trials.js interface:
//   encode(q) -> trial    full(trial) -> trial
// so the unit tests drive it with a synthetic encoder and metric.
//
// Fast and Balanced (docs/phase4/search-by-curve.md):
//   1. Encode and fully check the user's current quality.
//   2. Photos lose score with falling quality along nearly the same curve,
//      TYPICAL. Shift it to pass through this image's own full checks and
//      read off the lowest quality that should meet the score and the colour
//      shift limit.
//   3. Encode and fully check that quality. Each check moves the curve, and
//      narrows the range between the highest quality that failed and the
//      lowest that qualified. Repeat while the budgets last.
//   A quality rejected for too little saving caps the search: higher
//   qualities are larger. The curve only picks what to test next. A wrong
//   curve costs file size, never a candidate that misses the policy.
//   The result is "best verified among tested candidates", never a proven
//   optimum: score and size are only nearly monotonic in quality.
// Thorough: every legal quality, lowest first. Each one that saves enough is
//   fully checked, without pruning on a score. Once a qualifying result exists,
//   a later trial strictly larger than it is size-pruned: it cannot be the
//   smallest. The search is complete only if every quality was covered with
//   no failure.
//
// Budgets count distinct qualities tested and fully checked in this run, so
// a result does not depend on what an earlier run left in the cache.

import { MODES, CANCELLED, savingsFailure, savingsLimit } from './policy.js';

// [quality, SSIMULACRA 2, colour shift]: averages over nine pictures at 15
// sizes, measured 2026-12-22 in Chromium (docs/phase4/search-by-curve.md).
export const TYPICAL = [
  [40, 56.9, 0.62], [43, 58.7, 0.60], [46, 61.4, 0.58], [49, 63.5, 0.54],
  [52, 64.5, 0.51], [55, 65.8, 0.50], [58, 67.5, 0.49], [61, 68.7, 0.46],
  [64, 69.5, 0.45], [67, 71.3, 0.36], [70, 73.0, 0.32], [73, 74.8, 0.28],
  [76, 77.2, 0.22], [79, 78.2, 0.21], [82, 80.4, 0.18], [85, 82.5, 0.14],
];

// The same for MozJPEG, whose quality numbers mean something else
// (docs/phase4/mozjpeg.md).
export const TYPICAL_MOZJPEG = [
  [40, 53.3, 0.63], [43, 55.1, 0.59], [46, 57.7, 0.56], [49, 59.8, 0.51],
  [52, 61.4, 0.50], [55, 62.9, 0.49], [58, 64.2, 0.48], [61, 65.6, 0.47],
  [64, 66.5, 0.46], [67, 68.8, 0.36], [70, 70.9, 0.31], [73, 73.1, 0.25],
  [76, 75.2, 0.22], [79, 76.4, 0.21], [82, 78.5, 0.18], [85, 80.7, 0.14],
  [88, 82.5, 0.13], [91, 85.2, 0.09],
];

// The same for the browser's WebP, from nine pictures at 23 sizes
// (docs/phase3/webp.md).
export const TYPICAL_WEBP = [
  [40, 52.4, 0.48], [46, 55.6, 0.45], [52, 58.2, 0.42], [58, 60.6, 0.39],
  [64, 63.2, 0.37], [70, 65.2, 0.36], [75, 66.9, 0.34], [80, 71.9, 0.31],
  [84, 75.4, 0.29], [88, 79.2, 0.27], [91, 82.0, 0.25], [93, 83.7, 0.23],
  [95, 85.4, 0.22],
];

export const CURVES = { browser: TYPICAL, mozjpeg: TYPICAL_MOZJPEG, webp: TYPICAL_WEBP };

// Points added to the minimum score when only one full check is left, so the
// last one is likely to qualify. A miss costs more when the result in hand is
// more than FAR qualities above the failed one, and most when there is none.
const LAST_MARGIN = 0.5;
const LAST_MARGIN_FAR = 1;
const LAST_MARGIN_NONE = 1.5;
const FAR = 5;

// File size grows by about this share per quality step.
const SIZE_STEP = 0.035;

// Between two points of a table, and along its end lines outside it.
function interpolate(points, q) {
  let i = points.findIndex(p => p[0] >= q);
  if (i === -1) i = points.length - 1;
  if (i === 0) i = 1;
  const [a, b] = [points[i - 1], points[i]];
  return a[1] + ((b[1] - a[1]) * (q - a[0])) / (b[0] - a[0]);
}

// The typical curve moved to pass through the measured points: between two
// of them the distance changes evenly, outside them it stays the same.
function fitted(typical, measured) {
  const gaps = measured.map(([q, v]) => [q, v - typical(q)]).sort((a, b) => a[0] - b[0]);
  return q => {
    if (!gaps.length) return typical(q);
    if (q <= gaps[0][0]) return typical(q) + gaps[0][1];
    const last = gaps[gaps.length - 1];
    if (q >= last[0]) return typical(q) + last[1];
    return typical(q) + interpolate(gaps, q);
  };
}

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
export async function runSearch(runner, policy, { startQuality = null, onProgress = () => {}, now = () => performance.now(), gate = null, curve = TYPICAL } = {}) {
  const typicalScore = q => interpolate(curve.map(([x, score]) => [x, score]), q);
  // The colour shift is compared as a ratio, so its logarithm is used.
  const typicalShift = q => interpolate(curve.map(([x, , shift]) => [x, Math.log(shift)]), q);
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
    const checked = () => [...trials.values()].filter(t => t.full && typeof t.full.ssimulacra2 === 'number');
    let next = Number.isInteger(startQuality) && startQuality >= lo && startQuality <= hi ? startQuality : hi;
    let cap = hi + 1;   // every quality from here up is too large
    let jump = 1;       // grows with each rejection in a row for its size
    while (next !== null && canEncode(next)) {
      const t = await encode(next);
      // The same metadata or format fault would hit every quality.
      if (!t.formatOk) return;
      if (savingsFailure(t.originalBytes, t.finalBytes, policy)) {
        cap = Math.min(cap, t.quality);
        const over = Math.log(t.finalBytes / Math.max(1, savingsLimit(t.originalBytes, policy)));
        const step = Math.max(1, Math.ceil(over / SIZE_STEP)) * jump;
        jump *= 2;
        next = pick(checked(), cap, Math.max(lo, cap - step));
        continue;
      }
      jump = 1;
      if (!canFull(t)) return;
      await full(t);
      next = pick(checked(), cap, hi);
      // No check left: encoding another quality could not lead to a result.
      if (next !== null && fullyChecked.size >= mode.maxFullChecks) {
        stopReason = stopReason || 'full-check budget';
        return;
      }
    }
  }

  // The next quality to test, or null when no untested one can be better.
  // upTo: the highest quality expected to save enough.
  function pick(checked, cap, upTo) {
    const top = Math.min(cap, best ? best.quality : hi + 1);
    const low = Math.max(lo - 1, ...checked.filter(t => !t.qualified && t.quality < top).map(t => t.quality));
    const open = [];
    for (let q = low + 1; q < top && q <= upTo; q++) if (!trials.has(q)) open.push(q);
    if (!open.length) return null;
    const score = fitted(typicalScore, checked.map(t => [t.quality, t.full.ssimulacra2]));
    const shift = fitted(typicalShift, checked.filter(t => t.full.colourShift > 0)
      .map(t => [t.quality, Math.log(t.full.colourShift)]));
    const passes = (q, margin) => score(q) >= policy.minScore + margin && Math.exp(shift(q)) <= policy.maxColourShift;
    const isLast = fullyChecked.size === mode.maxFullChecks - 1;
    let margin = 0;
    if (isLast) margin = !best ? LAST_MARGIN_NONE : best.quality - low > FAR ? LAST_MARGIN_FAR : LAST_MARGIN;
    const found = open.find(q => passes(q, margin));
    if (found !== undefined) return found;
    // Nothing should pass. With a result in hand, try its lower neighbour
    // only if it is close; without one, the highest quality is the last chance.
    const highest = open[open.length - 1];
    return !best || passes(highest, 0) ? highest : null;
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
// The WebP rates come from a 12 MP photo at quality 80, 88 and 93.
export const RATES = {
  chromium: { encode: 0.014, mozjpeg: 0.104, webp: 0.14, full: 0.44 },
  firefox: { encode: 0.016, mozjpeg: 0.125, webp: 0.135, full: 0.46 },
};

export function engineFromUserAgent(ua = (globalThis.navigator && navigator.userAgent) || '') {
  return /Firefox\//.test(ua) ? 'firefox' : 'chromium';
}

// The budget gives the most trials; the fewest is one full check. Fast and
// Balanced encode a quality to check it. The few they encode only to find
// it too large are not counted.
// Thorough encodes every quality and fully checks between one and all.
export function estimateSeconds(policy, megapixels, engine = engineFromUserAgent(), encoder = 'browser') {
  const r = RATES[engine] || RATES.chromium;
  const n = policy.maxQuality - policy.minQuality + 1;
  const mode = MODES[policy.mode];
  const encodes = Math.min(mode.maxEncodes, n);
  const fullHigh = Math.min(mode.maxFullChecks, encodes);
  const encode = encoder === 'browser' ? r.encode : r[encoder];
  const all = policy.mode === 'thorough';
  const low = megapixels * ((all ? encodes : 1) * encode + r.full);
  const high = megapixels * ((all ? encodes : fullHigh) * encode + fullHigh * r.full);
  return { low, high, encodes, fullChecks: fullHigh };
}

export function formatEstimate({ low, high }) {
  const fmt = s => (s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`);
  return fmt(low) === fmt(high) ? `about ${fmt(high)}` : `about ${fmt(low)} to ${fmt(high)}`;
}
