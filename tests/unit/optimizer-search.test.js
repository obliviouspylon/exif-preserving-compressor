// Phase 2 O03: search, budgets, ties and completeness, on a synthetic
// encoder and metric so every outcome is exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, CANCELLED, savings, savingsFailure, qualifyTrial } from '../../static/js/optimizer/policy.js';
import { runSearch, isBetter, CURVES, estimateSeconds, formatEstimate, engineFromUserAgent } from '../../static/js/optimizer/search.js';

const ORIGINAL = 1_000_000;

// A smooth photo: size grows with quality, score too.
const smooth = q => ({ bytes: 200_000 + q * 8_000, full: 29.5 + q * 0.7, shift: 0.1 });

// spec(q) -> { bytes, full, shift, scoreError }
function fakeRunner(spec, policy) {
  const log = { encode: [], full: [] };
  let cancelAt = null;
  const runner = {
    log,
    cancelOnEncode(q) { cancelAt = q; },
    async encode(q) {
      if (q === cancelAt) throw new Error(CANCELLED);
      log.encode.push(q);
      const s = spec(q);
      const saveFail = savingsFailure(ORIGINAL, s.bytes, policy);
      return {
        quality: q, type: 'image/jpeg', originalBytes: ORIGINAL, finalBytes: s.bytes,
        ...savings(ORIGINAL, s.bytes), formatOk: true, candidateIdentity: `id${q}`,
        rejected: !!saveFail, reasons: saveFail ? [saveFail] : [], full: null, qualified: false,
      };
    },
    async full(t) {
      if (t.full || t.rejected) return t;
      log.full.push(t.quality);
      const s = spec(t.quality);
      if (s.scoreError) {
        t.rejected = true;
        t.reasons.push('Scoring failed: worker crashed');
        return t;
      }
      t.full = { scope: 'full', ssimulacra2: s.full, colourShift: s.shift, identical: false };
      const r = qualifyTrial(t, policy);
      t.qualified = r.qualified;
      t.reasons.push(...r.reasons);
      return t;
    },
  };
  return runner;
}

const policy = over => ({ ...DEFAULT_POLICY, minSavedPct: 0, ...over });
const run = (spec, over = {}, opts = {}) => {
  const p = policy(over);
  const runner = fakeRunner(spec, p);
  if (opts.cancelOnEncode) runner.cancelOnEncode(opts.cancelOnEncode);
  return runSearch(runner, p, { startQuality: 82, now: opts.now || (() => 0), ...opts }).then(r => ({ r, log: runner.log }));
};

// Lowest quality with full >= 80 on the smooth photo: 29.5 + 0.7q >= 80 -> q >= 72.14 -> 73.
test('Balanced finds the threshold quality within its budget and labels it honestly', async () => {
  const { r, log } = await run(smooth);
  assert.equal(r.status, 'recommended');
  // The last check aims a little above the minimum, so 74 is allowed too.
  assert.ok([73, 74].includes(r.best.quality), `quality ${r.best.quality}`);
  assert.equal(r.complete, false);
  assert.match(r.reasons[0], /Best verified among tested candidates/);
  assert.equal(log.encode[0], 82, 'the current quality comes first');
  assert.deepEqual(log.encode, log.full, 'every encode that saves enough is checked');
  assert.ok(log.full.length <= 3);
  assert.ok(r.trials.every(t => !('blob' in t)));
});

for (const [name, curve] of Object.entries(CURVES)) {
  test(`the ${name} curve: the score rises with quality and the colour shift falls`, () => {
    for (let i = 1; i < curve.length; i++) {
      assert.ok(curve[i][0] > curve[i - 1][0]);
      assert.ok(curve[i][1] > curve[i - 1][1]);
      assert.ok(curve[i][2] < curve[i - 1][2]);
    }
  });
}

// The curve of the owner's S23 photo: full score and colour shift.
const s23 = q => {
  const pts = [[40, 56.3, 0.65], [49, 61.8, 0.6], [58, 66.3, 0.55], [67, 70.2, 0.39], [76, 75.6, 0.2], [85, 81.5, 0.11]];
  const i = Math.max(1, pts.findIndex(x => x[0] >= q));
  const [a, b] = [pts[i - 1], pts[i]];
  const f = (q - a[0]) / (b[0] - a[0]);
  return { bytes: 200_000 + q * 8_000, full: a[1] + f * (b[1] - a[1]), shift: a[2] + f * (b[2] - a[2]) };
};

test('a low minimum score reaches a low quality instead of staying at the current one', async () => {
  // Preview scores used to send this search to quality 46, then stop at 82.
  const { r } = await run(s23, { minScore: 70 });
  assert.equal(r.status, 'recommended');
  assert.ok(r.best.quality >= 67 && r.best.quality <= 69, `quality ${r.best.quality}`);
});

test('a photo far from the typical curve still gets only a verified result', async () => {
  // 12 points above the curve at 82 and falling twice as fast.
  const spec = q => ({ ...smooth(q), full: 92 - (82 - q) * 1.4 });
  const { r, log } = await run(spec);
  assert.equal(r.status, 'recommended');
  assert.ok(r.best.full.ssimulacra2 >= 80);
  assert.ok(r.best.quality < 82);
  assert.ok(log.full.length <= 3);
});

test('the colour shift limit steers the search too', async () => {
  // The score allows quality 41, the colour shift only 60 and above.
  const spec = q => ({ ...smooth(q), full: 95, shift: q >= 60 ? 0.3 : 0.6 });
  const { r } = await run(spec);
  assert.equal(r.status, 'recommended');
  assert.ok(r.best.quality >= 60 && r.best.quality < 82, `quality ${r.best.quality}`);
});

test('qualities too large to save enough are skipped without a full check', async () => {
  // Only quality 70 and below saves 25%. Quality 70 scores 80.
  const spec = q => ({ bytes: 750_000 + (q - 70) * 20_000, full: 80 + (q - 70) * 0.7, shift: 0.1 });
  const { r, log } = await run(spec, { minSavedPct: 25 });
  assert.equal(r.status, 'recommended');
  assert.equal(r.best.quality, 70);
  assert.ok(log.full.every(q => q <= 70), log.full.join(' '));
});

test('a format fault stops the search', async () => {
  const p = policy({});
  const runner = fakeRunner(smooth, p);
  const encode = runner.encode;
  runner.encode = async q => ({ ...(await encode(q)), formatOk: false, rejected: true, reasons: ['Metadata is missing'] });
  const r = await runSearch(runner, p, { startQuality: 82, now: () => 0 });
  assert.equal(r.status, 'no-qualifying-result');
  assert.equal(runner.log.encode.length, 1);
  assert.match(r.reasons.join(' '), /Metadata is missing/);
});

test('a score just below the minimum fails at full precision', async () => {
  const spec = q => ({ ...smooth(q), full: q === 85 ? 79.99999 : 70 });
  const { r } = await run(spec, { mode: 'thorough' });
  assert.equal(r.status, 'no-qualifying-result');
  // Displayed as 80.00, still below the minimum.
  assert.match(r.reasons.join(' '), /SSIMULACRA 2 80\.00 is below the minimum 80/);
});

test('no saving: every quality is larger than the original, the original is kept', async () => {
  const { r, log } = await run(q => ({ ...smooth(q), bytes: 1_100_000 + q }));
  assert.equal(r.status, 'no-qualifying-result');
  assert.equal(r.best, null);
  assert.equal(log.full.length, 0);
  assert.match(r.reasons.join(' '), /Not smaller/);
});

test('an already optimized JPEG that saves less than the floor keeps the original', async () => {
  const { r } = await run(q => ({ ...smooth(q), bytes: 960_000 + q * 100 }), { minSavedPct: 10 });
  assert.equal(r.status, 'no-qualifying-result');
  assert.match(r.reasons.join(' '), /below the 10% minimum/);
});

test('Fast stays within 5 encodes and 2 full checks', async () => {
  const { r, log } = await run(smooth, { mode: 'fast' });
  assert.ok(log.encode.length <= 5);
  assert.ok(log.full.length <= 2);
  if (r.status === 'recommended') assert.ok(r.best.full.ssimulacra2 >= 80);
});

test('when nothing is expected to pass, the highest quality is still checked', async () => {
  const { r, log } = await run(q => ({ ...smooth(q), full: q === 85 ? 81 : 70 }));
  assert.deepEqual(log.full, [82, 85]);
  assert.equal(r.best.quality, 85);
});

test('budget exhausted with nothing verified is reported as such', async () => {
  let t = 0;
  const now = () => (t += 1000);
  const { r } = await run(smooth, { maxElapsedMs: 2500 }, { now });
  assert.equal(r.status, 'budget-exhausted');
  assert.equal(r.stopReason, 'time limit');
  assert.match(r.reasons[0], /none verified/);
});

test('Thorough on a nonmonotonic encoder finds the true minimum and reports complete', async () => {
  // Quality 60 is an outlier: smaller than its neighbours and qualifying.
  // A binary search on a smooth curve would not land on it.
  const spec = q => {
    if (q === 60) return { bytes: 500_000, full: 85, shift: 0.1 };
    return smooth(q);
  };
  const { r, log } = await run(spec, { mode: 'thorough' });
  assert.equal(r.best.quality, 60);
  assert.equal(r.complete, true);
  assert.match(r.reasons[0], /Smallest qualifying result across the tested quality range/);
  assert.equal(log.encode.length, 46);
  // Every quality above 60 that is larger than the best is size-pruned.
  assert.ok(r.trials.filter(t => t.quality > 60).every(t => t.pruned));
});

test('Thorough with a scoring failure is not complete', async () => {
  const spec = q => (q === 41 ? { ...smooth(q), scoreError: true } : smooth(q));
  const { r } = await run(spec, { mode: 'thorough' });
  assert.equal(r.status, 'recommended');
  assert.equal(r.complete, false);
  assert.match(r.reasons[0], /Best verified/);
});

test('Thorough with no qualifying quality is complete and says so', async () => {
  const { r } = await run(q => ({ ...smooth(q), full: 50 }), { mode: 'thorough' });
  assert.equal(r.status, 'no-qualifying-result');
  assert.equal(r.complete, true);
});

test('cancel returns no recommendation', async () => {
  const { r } = await run(smooth, {}, { cancelOnEncode: 82 });
  assert.equal(r.status, 'cancelled');
  assert.equal(r.best, null);
});

test('ties: smaller bytes, then higher score, then higher quality, then identity', () => {
  const t = (q, bytes, s, id = `id${q}`) => ({ quality: q, finalBytes: bytes, full: { ssimulacra2: s }, candidateIdentity: id });
  assert.equal(isBetter(t(70, 100, 80), t(71, 101, 90)), true);
  assert.equal(isBetter(t(70, 100, 81), t(71, 100, 80)), true);
  assert.equal(isBetter(t(72, 100, 80), t(71, 100, 80)), true);
  assert.equal(isBetter(t(70, 100, 80, 'a'), t(70, 100, 80, 'b')), true);
  assert.equal(isBetter(t(70, 100, 80, 'b'), t(70, 100, 80, 'a')), false);
});

test('tied final sizes pick the higher score in Thorough', async () => {
  const spec = q => (q >= 74 && q <= 75 ? { bytes: 400_000, full: q === 74 ? 85 : 86, shift: 0.1 } : { ...smooth(q), full: 50 });
  const { r } = await run(spec, { mode: 'thorough' });
  assert.equal(r.best.quality, 75);
});

test('running-time estimate follows the mode budget and the browser', () => {
  const p = policy({});
  const chrome = estimateSeconds(p, 24, 'chromium');
  assert.equal(chrome.encodes, 8);
  assert.equal(chrome.fullChecks, 3);
  assert.ok(chrome.low > 10 && chrome.high < 60, JSON.stringify(chrome));
  // O06: Firefox 162 measured within 10% of Chromium.
  const ff = estimateSeconds(p, 24, 'firefox');
  assert.ok(ff.high >= chrome.high && ff.high < chrome.high * 1.25, JSON.stringify(ff));
  const moz = estimateSeconds(p, 24, 'chromium', 'mozjpeg');
  assert.ok(moz.high > chrome.high + 5 && moz.high < chrome.high + 10, JSON.stringify(moz));
  const thorough = estimateSeconds(policy({ mode: 'thorough' }), 24, 'chromium');
  assert.equal(thorough.encodes, 46);
  assert.ok(thorough.high > 6 * 60);
  assert.match(formatEstimate(thorough), /min$/);
  assert.equal(formatEstimate({ low: 0.2, high: 0.4 }), 'about 1 s');
  assert.equal(engineFromUserAgent('Mozilla/5.0 Firefox/162.0'), 'firefox');
  assert.equal(engineFromUserAgent('Chrome/161'), 'chromium');
});
