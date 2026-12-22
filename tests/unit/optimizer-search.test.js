// Phase 2 O03: search, budgets, ties and completeness, on a synthetic
// encoder and metric so every outcome is exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, CANCELLED, savings, savingsFailure, qualifyTrial } from '../../static/js/optimizer/policy.js';
import { runSearch, isBetter, PREVIEW_MARGIN, estimateSeconds, formatEstimate, engineFromUserAgent } from '../../static/js/optimizer/search.js';

const ORIGINAL = 1_000_000;

// A smooth photo: size grows with quality, score too. full = preview - 0.5.
const smooth = q => ({ bytes: 200_000 + q * 8_000, preview: 30 + q * 0.7, full: 29.5 + q * 0.7, shift: 0.1 });

// spec(q) -> { bytes, preview, full, shift, scoreError }
function fakeRunner(spec, policy) {
  const log = { encode: [], preview: [], full: [] };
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
        rejected: !!saveFail, reasons: saveFail ? [saveFail] : [], preview: null, full: null, qualified: false,
      };
    },
    async preview(t) {
      log.preview.push(t.quality);
      t.preview = { scope: 'preview', ssimulacra2: spec(t.quality).preview };
      return t;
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
  assert.equal(r.best.quality, 73);
  assert.equal(r.complete, false);
  assert.match(r.reasons[0], /Best verified among tested candidates/);
  assert.ok(log.encode.length <= 8, `encodes ${log.encode.length}`);
  assert.ok(log.full.length <= 3);
  assert.deepEqual(log.encode.slice(0, 2), [82, 85]);
  assert.ok(r.trials.every(t => !('blob' in t)));
});

test('exact previews: Balanced lands on the true minimum', async () => {
  // Preview equals full: 29.9 + 0.7q >= 80 first at 72.
  const spec = q => ({ ...smooth(q), preview: 29.9 + q * 0.7, full: 29.9 + q * 0.7 });
  const { r, log } = await run(spec);
  assert.equal(PREVIEW_MARGIN, 1);
  assert.equal(log.full[0], 82, 'the current quality calibrates first');
  assert.equal(r.best.quality, 72);
});

test('preview passes, full fails: no preview-only acceptance, it steps up', async () => {
  // Preview is optimistic by 5 points.
  const spec = q => ({ ...smooth(q), preview: 35 + q * 0.7, full: 29.5 + q * 0.7 });
  const { r, log } = await run(spec);
  // 29.5 + 0.7q >= 80 first at 73. Calibration at 82 measures the 5.5
  // point optimism; the search then checks 74 and the near miss 73.
  assert.deepEqual(log.full, [82, 74, 73]);
  assert.equal(r.status, 'recommended');
  assert.equal(r.best.quality, 73);
  for (const t of r.trials) if (t.full !== null && t.full < 80) assert.equal(t.qualified, false);
});

test('a score just below the minimum fails at full precision', async () => {
  const spec = q => ({ ...smooth(q), preview: 70, full: q === 85 ? 79.99999 : 70 });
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
  assert.equal(log.preview.length, 0);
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

test('when calibration fails and no preview passes, the highest quality is still checked', async () => {
  const { r, log } = await run(q => ({ ...smooth(q), preview: 90, full: q === 85 ? 81 : 79 }));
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
    if (q === 60) return { bytes: 500_000, preview: 70, full: 85, shift: 0.1 };
    return smooth(q);
  };
  const { r, log } = await run(spec, { mode: 'thorough' });
  assert.equal(r.best.quality, 60);
  assert.equal(r.complete, true);
  assert.match(r.reasons[0], /Smallest qualifying result across the tested quality range/);
  assert.equal(log.encode.length, 46);
  assert.equal(log.preview.length, 0, 'Thorough does not prune on preview');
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
  const { r } = await run(smooth, {}, { cancelOnEncode: 85 });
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
  const spec = q => (q >= 74 && q <= 75 ? { bytes: 400_000, preview: 90, full: q === 74 ? 85 : 86, shift: 0.1 } : { ...smooth(q), full: 50 });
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
  const thorough = estimateSeconds(policy({ mode: 'thorough' }), 24, 'chromium');
  assert.equal(thorough.encodes, 46);
  assert.ok(thorough.high > 6 * 60);
  assert.match(formatEstimate(thorough), /min$/);
  assert.equal(formatEstimate({ low: 0.2, high: 0.4 }), 'about 1 s');
  assert.equal(engineFromUserAgent('Mozilla/5.0 Firefox/162.0'), 'firefox');
  assert.equal(engineFromUserAgent('Chrome/161'), 'chromium');
});
