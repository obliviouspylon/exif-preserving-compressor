// Phase 2 O01/O02: optimizer policy, PNG skip rules and trial qualification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY, PRESETS, policyFromPreset, validatePolicy, policyRevision,
  encoderIdentity, pngSkipReason, savings, qualifyTrial,
} from '../../static/js/optimizer/policy.js';

const jpegTrial = (over = {}) => ({
  type: 'image/jpeg', originalBytes: 1_000_000, finalBytes: 600_000, formatOk: true,
  full: { scope: 'full', ssimulacra2: 85, colourShift: 0.12, identical: false },
  ...over,
});

test('presets set SSIMULACRA 2 thresholds that match the score bands', () => {
  assert.deepEqual(Object.values(PRESETS).map(p => p.minScore), [90, 80, 70]);
  assert.equal(DEFAULT_POLICY.minScore, 80);
  assert.equal(DEFAULT_POLICY.maxColourShift, 0.5);
  const p = policyFromPreset('conservative', { minSavedBytes: 102400 });
  assert.equal(p.minScore, 90);
  assert.equal(p.minSavedPct, 5);
  assert.equal(p.minSavedBytes, 102400);
  assert.throws(() => policyFromPreset('nope'));
});

test('validation rejects out-of-range and non-finite values', () => {
  assert.deepEqual(validatePolicy(DEFAULT_POLICY), []);
  const bad = { ...DEFAULT_POLICY, minScore: NaN, minSavedPct: 100, minSavedBytes: -1, minQuality: 50, maxQuality: 40, mode: 'x', maxColourShift: -0.5 };
  const errors = validatePolicy(bad);
  assert.equal(errors.length, 6, errors.join('\n'));
  assert.match(validatePolicy({ ...DEFAULT_POLICY, maxQuality: 95 })[0], /1 to 85/);
  assert.deepEqual(validatePolicy({ ...DEFAULT_POLICY, maxQuality: 95 }, { allowAbove85: true }), []);
  assert.match(validatePolicy({ ...DEFAULT_POLICY, minQuality: 40.5 })[0], /whole numbers/);
});

test('policy revision changes with decision fields only', () => {
  const a = policyRevision(DEFAULT_POLICY);
  assert.equal(a, policyRevision({ ...DEFAULT_POLICY, preset: 'custom', maxElapsedMs: 1 }));
  assert.notEqual(a, policyRevision({ ...DEFAULT_POLICY, minScore: 80.01 }));
  assert.match(a, /^optimizer-policy-v2:/);
});

test('encoder identity carries the user agent, so two browsers never share a cache key', () => {
  const chrome = encoderIdentity({ userAgent: 'Chrome/161', userAgentData: { brands: [{ brand: 'Chromium', version: '161' }] } });
  const firefox = encoderIdentity({ userAgent: 'Firefox/162' });
  assert.notEqual(chrome, firefox);
  assert.match(chrome, /Chromium\/161/);
  assert.equal(encoderIdentity({}), 'canvas-convertToBlob|unknown');
});

test('PNG skip rules: only an animated PNG is skipped before encoding', () => {
  assert.equal(pngSkipReason(null), null);
  assert.equal(pngSkipReason({ bitDepth: 8, colorType: 2 }), null);
  assert.equal(pngSkipReason({ bitDepth: 16, colorType: 2 }), null);
  assert.equal(pngSkipReason({ bitDepth: 8, colorType: 3 }), null);
  assert.equal(pngSkipReason({ bitDepth: 8, colorType: 6, animated: false }), null);
  assert.match(pngSkipReason({ bitDepth: 8, colorType: 6, animated: true }), /Animated PNG/);
});

test('a qualifying JPEG trial passes every rule', () => {
  assert.deepEqual(qualifyTrial(jpegTrial(), DEFAULT_POLICY), { qualified: true, reasons: [] });
  assert.deepEqual(savings(1000, 900), { savedBytes: 100, savedPct: 10 });
});

test('a score just below the minimum fails, with no rounding', () => {
  const r = qualifyTrial(jpegTrial({ full: { scope: 'full', ssimulacra2: 79.9999999, colourShift: 0.1 } }), DEFAULT_POLICY);
  assert.equal(r.qualified, false);
  assert.match(r.reasons[0], /below the minimum 80/);
  assert.equal(qualifyTrial(jpegTrial({ full: { scope: 'full', ssimulacra2: 80, colourShift: 0.1 } }), DEFAULT_POLICY).qualified, true);
});

test('savings floors: no saving, too few bytes and too small a share all fail', () => {
  assert.match(qualifyTrial(jpegTrial({ finalBytes: 1_000_000 }), DEFAULT_POLICY).reasons[0], /Not smaller/);
  assert.match(qualifyTrial(jpegTrial({ finalBytes: 1_200_000 }), DEFAULT_POLICY).reasons[0], /Not smaller/);
  assert.match(qualifyTrial(jpegTrial({ finalBytes: 950_000 }), DEFAULT_POLICY).reasons[0], /5\.0%, below the 10%/);
  const bytesFloor = { ...DEFAULT_POLICY, minSavedPct: 0, minSavedBytes: 500_000 };
  assert.match(qualifyTrial(jpegTrial(), bytesFloor).reasons[0], /400000 bytes, below/);
});

test('colour shift limit rejects a colour shift that SSIMULACRA 2 alone would pass', () => {
  const r = qualifyTrial(jpegTrial({ full: { scope: 'full', ssimulacra2: 92, colourShift: 0.8 } }), DEFAULT_POLICY);
  assert.equal(r.qualified, false);
  assert.match(r.reasons[0], /Colour shift 0\.80 is above the limit 0\.5/);
  const missing = qualifyTrial(jpegTrial({ full: { scope: 'full', ssimulacra2: 92 } }), DEFAULT_POLICY);
  assert.match(missing.reasons[0], /could not be measured/);
});

test('preview-only or unavailable scores never qualify', () => {
  assert.match(qualifyTrial(jpegTrial({ full: null }), DEFAULT_POLICY).reasons[0], /No full-resolution/);
  assert.match(qualifyTrial(jpegTrial({ full: { scope: 'preview', ssimulacra2: 95, colourShift: 0 } }), DEFAULT_POLICY).reasons[0], /No full-resolution/);
  assert.match(qualifyTrial(jpegTrial({ full: { scope: 'full', ssimulacra2: null, colourShift: 0 } }), DEFAULT_POLICY).reasons[0], /unavailable/);
});

test('PNG qualifies on exact pixels and savings, not on a score', () => {
  const png = over => jpegTrial({ type: 'image/png', full: { scope: 'full', ssimulacra2: null, colourShift: 0, identical: true }, ...over });
  assert.equal(qualifyTrial(png(), DEFAULT_POLICY).qualified, true);
  assert.match(qualifyTrial(png({ full: { scope: 'full', identical: false } }), DEFAULT_POLICY).reasons[0], /pixel for pixel/);
});

test('a failed format check alone fails the trial', () => {
  assert.match(qualifyTrial(jpegTrial({ formatOk: false }), DEFAULT_POLICY).reasons[0], /format/);
});
