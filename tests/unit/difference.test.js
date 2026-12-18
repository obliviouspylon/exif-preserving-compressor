// Raw difference map and gain lookup table (spec 1.4, 1.6, 1.9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPng } from '../helpers/png.js';
import { differenceMap, gainLut, GAINS } from '../../static/js/difference.js';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssim_reference.json', root), 'utf8'));
const pair = name => {
  const p = ref.pairs.find(x => x.name === name);
  return [readPng(fileURLToPath(new URL(p.a, root))), readPng(fileURLToPath(new URL(p.b, root)))];
};

function solid(w, h, rgba) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < d.length; i += 4) d.set(rgba, i);
  return d;
}

test('identical images give an all-black map at every gain', () => {
  const [a] = pair('identical');
  const d = differenceMap(a.data, a.data, a.width, a.height);
  assert.ok(d.every(v => v === 0));
  for (const g of GAINS) assert.equal(gainLut(g)[0], 0);
});

test('one-pixel + and - changes give the same intensity at the same place', () => {
  const [a, plus] = pair('one_pixel_plus');
  const [, minus] = pair('one_pixel_minus');
  const dp = differenceMap(a.data, plus.data, a.width, a.height);
  const dm = differenceMap(a.data, minus.data, a.width, a.height);
  const at = 20 * a.width + 30;
  assert.ok(dp[at] > 0);
  assert.equal(dp[at], dm[at]);
  assert.equal(dp.filter(v => v > 0).length, 1);
  assert.equal(dm.filter(v => v > 0).length, 1);
});

test('gain saturates predictably: at 8×, a raw 32 is white', () => {
  const lut = gainLut(8);
  assert.equal(lut[31], 248);
  assert.equal(lut[32], 255);
  assert.equal(lut[255], 255);
  assert.equal(gainLut(1)[100], 100);
  assert.equal(gainLut(32)[8], 255);
  assert.deepEqual(GAINS, [1, 2, 4, 8, 16, 32]);
});

test('equal-luma colour shift shows in the map', () => {
  const [a, b] = pair('equal_luma_colour_shift');
  const d = differenceMap(a.data, b.data, a.width, a.height);
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  assert.ok(mean > 15, `mean D ${mean}`);
});

test('alpha changes show; hidden RGB under alpha 0 does not', () => {
  const hidden = differenceMap(solid(4, 4, [10, 20, 30, 0]), solid(4, 4, [200, 100, 50, 0]), 4, 4);
  assert.ok(hidden.every(v => v === 0));
  // White at alpha 255 vs 128: invisible over white, 127 over black.
  const half = differenceMap(solid(4, 4, [255, 255, 255, 255]), solid(4, 4, [255, 255, 255, 128]), 4, 4);
  assert.ok(half.every(v => v === 127));
  // Alpha-only change of black pixels: shows through the alpha difference.
  const black = differenceMap(solid(4, 4, [0, 0, 0, 255]), solid(4, 4, [0, 0, 0, 200]), 4, 4);
  assert.ok(black.every(v => v === 55));
});
