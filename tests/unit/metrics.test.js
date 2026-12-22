// Pixel statistics, alignment and the preview downsample (spec 1.5, 1.6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPng } from '../helpers/png.js';
import { pixelStats, colourShift, downsampleArea, checkAlignment, flattenOnto } from '../../static/js/metrics.js';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssim_reference.json', root), 'utf8'));
const load = name => {
  const p = ref.pairs.find(x => x.name === name);
  return [readPng(fileURLToPath(new URL(p.a, root))), readPng(fileURLToPath(new URL(p.b, root)))];
};

export function solid(w, h, rgba) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < d.length; i += 4) d.set(rgba, i);
  return d;
}

test('identical images: no error, 100% exact, infinite PSNR as null', () => {
  const [a] = load('identical');
  const s = pixelStats(a.data, a.data, a.width, a.height);
  assert.equal(s.exactPixelPct, 100);
  assert.equal(s.identical, true);
  assert.equal(s.maxError, 0);
  assert.equal(s.psnr, null);
  assert.equal(s.psnrInfinite, true);
  assert.equal(s.rgbPolicy, 'opaque RGB');
});

test('one changed pixel: exact share, max error and changed share', () => {
  const [a, b] = load('one_pixel_plus');
  const s = pixelStats(a.data, b.data, a.width, a.height);
  assert.equal(s.exactPixelPct, 100 * (a.width * a.height - 1) / (a.width * a.height));
  assert.ok(s.maxError > 0 && s.maxError <= 40);
  assert.ok(Number.isFinite(s.psnr));
});

test('equal-luma colour shift is flagged by mean RGB error', () => {
  const [a, b] = load('equal_luma_colour_shift');
  const s = pixelStats(a.data, b.data, a.width, a.height);
  assert.ok(s.meanAbsError > 10, `mean error ${s.meanAbsError}`);
  assert.ok(s.changedPct > 90);
});

test('alpha: hidden RGB under alpha 0 counts as equal; alpha changes are counted', () => {
  const s = pixelStats(solid(12, 12, [10, 20, 30, 0]), solid(12, 12, [200, 100, 50, 0]), 12, 12);
  assert.equal(s.exactPixelPct, 100);
  assert.equal(s.maxError, 0);
  assert.equal(s.hasAlpha, true);
  assert.equal(s.rgbPolicy, 'composite over black');

  const s2 = pixelStats(solid(12, 12, [255, 255, 255, 255]), solid(12, 12, [255, 255, 255, 128]), 12, 12);
  assert.equal(s2.exactPixelPct, 0);
  assert.equal(s2.alphaChangedPixels, 144);
  assert.equal(s2.alphaMaxDiff, 127);
  assert.equal(s2.changedPct, 100);
});

test('alignment refuses different sizes instead of scaling', () => {
  const r = checkAlignment({ width: 10, height: 20 }, { width: 20, height: 10 });
  assert.equal(r.comparable, false);
  assert.match(r.warning, /Not comparable/);
  assert.equal(checkAlignment({ width: 5, height: 5 }, { width: 5, height: 5 }).comparable, true);
});

test('preview downsample is deterministic and keeps flat colour exact', () => {
  const a = solid(3200, 10, [100, 150, 200, 255]);
  const r = downsampleArea(a, 3200, 10, 1600);
  assert.equal(r.factor, 2);
  assert.equal(r.width, 1600);
  assert.equal(r.height, 5);
  assert.deepEqual([...r.data.slice(0, 4)], [100, 150, 200, 255]);
  assert.equal(downsampleArea(a, 3200, 10, 4000).factor, 1);
  // Transparent pixels do not bleed hidden RGB into the average.
  const t = new Uint8ClampedArray([255, 0, 0, 0, 0, 0, 255, 255]);
  assert.deepEqual([...downsampleArea(t, 2, 1, 1).data], [0, 0, 255, 128]);
});

test('flattenOnto composites straight alpha onto a colour and makes every pixel opaque (PL02)', () => {
  const px = Uint8ClampedArray.of(200, 100, 0, 255, 200, 100, 0, 0, 200, 100, 0, 51);
  assert.deepEqual([...flattenOnto(px, [255, 255, 255])], [200, 100, 0, 255, 255, 255, 255, 255, 244, 224, 204, 255]);
});

// A mid-grey image with strong per-pixel noise, and the same image smooth.
function grain(w, h, amount) {
  const d = solid(w, h, [120, 130, 140, 255]);
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] += Math.round((rand() - 0.5) * amount);
  return d;
}

test('colour shift ignores lost grain that the mean RGB error counts', () => {
  const [a, b] = [grain(256, 192, 24), solid(256, 192, [120, 130, 140, 255])];
  assert.ok(pixelStats(a, b, 256, 192).meanAbsError > 5);
  const shift = colourShift(a, b, 256, 192);
  assert.ok(shift < 0.4, `shift ${shift}`);
});

test('colour shift measures a tint exactly, also on part blocks and tiny images', () => {
  for (const [w, h] of [[256, 192], [100, 70], [5, 3], [1, 1]]) {
    const a = solid(w, h, [100, 100, 100, 255]);
    const near = (v, want) => assert.ok(Math.abs(v - want) < 1e-9, `${w}x${h}: ${v}`);
    near(colourShift(a, solid(w, h, [103, 100, 100, 255]), w, h), 1);
    near(colourShift(a, solid(w, h, [103, 100, 97, 255]), w, h), 2);
    near(colourShift(a, a, w, h), 0);
  }
});

test('colour shift counts a local tint that the whole image average hides', () => {
  const a = solid(64, 32, [100, 100, 100, 255]);
  const b = solid(64, 32, [100, 100, 100, 255]);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) b[(y * 64 + x) * 4] += x < 32 ? 6 : -6;
  assert.equal(colourShift(a, b, 64, 32), 2);
});

test('colour shift follows the transparency policy', () => {
  // Hidden colour under alpha 0 does not count.
  assert.equal(colourShift(solid(40, 40, [10, 20, 30, 0]), solid(40, 40, [200, 100, 50, 0]), 40, 40), 0);
  // White turning half transparent shows over black, black over white.
  assert.ok(Math.abs(colourShift(solid(40, 40, [255, 255, 255, 255]), solid(40, 40, [255, 255, 255, 128]), 40, 40) - 127) < 1e-9);
  assert.ok(Math.abs(colourShift(solid(40, 40, [0, 0, 0, 255]), solid(40, 40, [0, 0, 0, 128]), 40, 40) - 127) < 1e-9);
});
