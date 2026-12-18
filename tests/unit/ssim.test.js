// ssim-luma-v1 against the scikit-image reference (spec 1.5 and 1.9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPng } from '../helpers/png.js';
import { ssimLuma, ssimDisplay } from '../../static/js/ssim.js';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssim_reference.json', root), 'utf8'));
const load = rel => readPng(fileURLToPath(new URL(rel, root)));

for (const pair of ref.pairs) {
  test(`SSIM matches scikit-image: ${pair.name}`, () => {
    const a = load(pair.a);
    const b = load(pair.b);
    const { ssimRaw } = ssimLuma(a.data, b.data, a.width, a.height);
    if (pair.ssimRaw === null) {
      assert.equal(ssimRaw, null);
    } else {
      assert.ok(Math.abs(ssimRaw - pair.ssimRaw) <= ref.tolerance,
        `${ssimRaw} vs ${pair.ssimRaw}, diff ${Math.abs(ssimRaw - pair.ssimRaw)}`);
    }
  });
}

function solid(w, h, rgba) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < d.length; i += 4) d.set(rgba, i);
  return d;
}

test('display value: scaled index, clipped below 0, never 100.0 for changed pixels', () => {
  assert.equal(ssimDisplay(1, true), '100.0');
  assert.equal(ssimDisplay(0.98, false), '98.0');
  assert.equal(ssimDisplay(0.99996, false), '>99.9');
  assert.equal(ssimDisplay(-0.3, false), '0.0');
  assert.equal(ssimDisplay(null, false), null);
});

test('negative raw SSIM is kept, constant images stay finite', () => {
  for (const name of ['inverted', 'constant_vs_constant']) {
    const p = ref.pairs.find(x => x.name === name);
    const { ssimRaw } = ssimLuma(load(p.a).data, load(p.b).data, p.width, p.height);
    assert.ok(Number.isFinite(ssimRaw), name);
  }
  assert.ok(ref.pairs.find(x => x.name === 'inverted').ssimRaw < 0);
});

test('equal-luma colour shift keeps luma SSIM above 0.98', () => {
  const p = ref.pairs.find(x => x.name === 'equal_luma_colour_shift');
  const { ssimRaw } = ssimLuma(load(p.a).data, load(p.b).data, p.width, p.height);
  assert.ok(ssimRaw > 0.98, `SSIM ${ssimRaw}`);
});

test('transparency: scored over black and white, result is the lower', () => {
  // Same colour, alpha 255 vs 128, with texture so variance is not zero.
  const w = 16, h = 16;
  const a = solid(w, h, [0, 0, 0, 255]);
  const b = solid(w, h, [0, 0, 0, 128]);
  for (let i = 0; i < w * h; i++) {
    const v = (i * 37) % 256;
    a[i * 4] = a[i * 4 + 1] = a[i * 4 + 2] = v;
    b[i * 4] = b[i * 4 + 1] = b[i * 4 + 2] = v;
  }
  const r = ssimLuma(a, b, w, h);
  assert.ok(r.ssimBlack !== null && r.ssimWhite !== null);
  assert.equal(r.ssimRaw, Math.min(r.ssimBlack, r.ssimWhite));
  assert.notEqual(r.ssimBlack, r.ssimWhite);
  // Opaque input is scored once.
  assert.equal(ssimLuma(a, a, w, h).ssimBlack, null);
});

test('below 11 px: unavailable, not an error', () => {
  const a = solid(10, 40, [1, 2, 3, 255]);
  const r = ssimLuma(a, a, 10, 40);
  assert.equal(r.ssimRaw, null);
  assert.match(r.unavailable, /11 px/);
});
