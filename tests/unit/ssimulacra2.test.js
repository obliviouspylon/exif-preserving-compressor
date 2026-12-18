// SSIMULACRA 2 against the ssimulacra2 Rust crate, version 0.5.1
// (tests/reference/ssimulacra2, run with npm run reference:ssimulacra2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPng } from '../helpers/png.js';
import { ssimulacra2, ssimulacra2Display } from '../../static/js/ssimulacra2.js';
import { ssimLuma } from '../../static/js/ssim.js';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssimulacra2_reference.json', root), 'utf8')).pairs;
const load = name => [`${name}_a.png`, `${name}_b.png`].map(f => readPng(fileURLToPath(new URL(`tests/fixtures/ssimulacra2/${f}`, root))));
const score = name => {
  const [a, b] = load(name);
  return ssimulacra2(a.data, b.data, a.width, a.height);
};

// The crate computes in 32-bit floats with fused multiply-adds, and the
// metric is sensitive to rounding: the crate's own test allows 0.25 between
// machines, and a 64-bit build of this port differs by up to 0.37. Measured
// on these fixtures: at most 0.29.
const TOLERANCE = 0.35;

for (const [name, expected] of Object.entries(ref)) {
  test(`SSIMULACRA 2 matches the crate: ${name}`, () => {
    const r = score(name);
    if (expected.error) {
      assert.equal(r.score, null);
      assert.equal(r.unavailable, 'Smaller than 8 px');
    } else {
      assert.ok(Math.abs(r.score - expected.score) <= TOLERANCE,
        `${r.score} vs ${expected.score}, diff ${Math.abs(r.score - expected.score)}`);
    }
  });
}

test('identical images score exactly 100', () => {
  assert.equal(score('identical').score, 100);
});

test('banding that luma SSIM rates highly scores low', () => {
  const [a, b] = load('gradient_banding_16');
  const ssim = ssimLuma(a.data, b.data, a.width, a.height).ssimRaw;
  const s2 = ssimulacra2(a.data, b.data, a.width, a.height).score;
  assert.ok(ssim > 0.9, `SSIM ${ssim}`);
  assert.ok(s2 < 30, `SSIMULACRA 2 ${s2}`);
  // Finer steps of the same gradient score much higher.
  assert.ok(score('gradient_banding_4').score > 85);
});

test('a colour change with equal luma lowers the score', () => {
  assert.ok(score('scene_equal_luma_colour_shift').score < 80);
});

function solid(w, h, rgba) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < d.length; i += 4) d.set(rgba, i);
  return d;
}

test('transparency: scored over black and white, result is the lower', () => {
  const w = 16, h = 16;
  const a = solid(w, h, [200, 40, 40, 255]);
  const b = solid(w, h, [200, 40, 40, 128]);
  for (let i = 0; i < a.length; i += 8) { a[i + 1] = 90; b[i + 1] = 90; }
  const r = ssimulacra2(a, b, w, h);
  assert.ok(r.scoreBlack < 100 && r.scoreWhite < 100);
  assert.equal(r.score, Math.min(r.scoreBlack, r.scoreWhite));
  // An opaque pair ignores the background.
  const o = ssimulacra2(a, a, w, h);
  assert.equal(o.score, 100);
  assert.equal(o.scoreBlack, null);
});

test('display value: one decimal, clipped at 0, never 100.0 for changed pixels', () => {
  assert.equal(ssimulacra2Display(100, true), '100.0');
  assert.equal(ssimulacra2Display(84.26, false), '84.3');
  assert.equal(ssimulacra2Display(99.97, false), '>99.9');
  assert.equal(ssimulacra2Display(-680.8, false), '0.0');
  assert.equal(ssimulacra2Display(null, false), null);
});
