// V04: comparison decode adapter, alignment policy and canvas size limit.
//
// The first group drives static/js/analysis-worker.js directly with fixture
// bytes. The second group runs the app and reads the analysis status that
// wizard.js writes on #comparison-container (data-analysis-status and
// data-analysis-reason).
//
// All tests carry @compress: they need OffscreenCanvas in a worker.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder,
} from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640, no ICC
const p3 = fixturePath('viewer', 'p3_scene.jpg');       // 320 x 200, Display P3
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320, alpha
const orient6 = fixturePath('phase0', 'jpeg_orient6_xmp_attr.jpg');
const adobe = fixturePath('viewer', 'adobe_rgb_scene.jpg'); // 320 x 200, Adobe RGB
// orient_k.jpg stores the upright scene transformed so that EXIF orientation
// k shows it upright again (tests/fixtures/make_orientation_adobe_fixtures.mjs).
const upright = fixturePath('viewer', 'orient_upright.png');
const orient = k => fixturePath('viewer', `orient_${k}.jpg`);

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

// Sends one analyze request to a fresh analysis worker and returns the result.
async function analyze(page, originalPath, candidatePath, extra = {}) {
  const files = {
    original: readFileSync(originalPath).toString('base64'),
    candidate: readFileSync(candidatePath).toString('base64'),
  };
  return page.evaluate(async ({ files, extra }) => {
    const blob = b64 => new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))]);
    const worker = new Worker('/js/analysis-worker.js', { type: 'module' });
    const result = await new Promise((resolve, reject) => {
      worker.onerror = e => reject(new Error(e.message));
      worker.onmessage = e => {
        if (e.data.type === 'result') resolve(e.data);
      };
      worker.postMessage({
        type: 'analyze', id: 1, originalKey: 'o', candidateKey: 'c',
        original: blob(files.original), candidate: blob(files.candidate),
        area: 0, areaLimit: 1e9, scope: 'full', stats: true, ...extra,
      });
    });
    worker.terminate();
    return result;
  }, { files, extra });
}

test.describe('decode adapter', () => {
  test('identical files: ready, 100% exact pixels, no error @compress', async ({ page }) => {
    const r = await analyze(page, scene, scene);
    expect(r.status).toBe('ready');
    expect([r.width, r.height]).toEqual([960, 640]);
    expect(r.colorSpace).toBe('srgb');
    expect(r.stats.exactPixelPct).toBe(100);
    expect(r.stats.maxError).toBe(0);
  });

  test('Display P3 file is colour-managed into sRGB @compress', async ({ page }) => {
    // Band 2 of the fixture is color(display-p3 0.3 0.7 0.4).
    const r = await analyze(page, p3, p3, { samplePoints: [[80, 70]] });
    expect(r.status).toBe('ready');
    const decoded = r.samples[0].original;

    const { expected, raw } = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d', { colorSpace: 'srgb' });
      ctx.fillStyle = 'color(display-p3 0.3 0.7 0.4)';
      ctx.fillRect(0, 0, 1, 1);
      return { expected: [...ctx.getImageData(0, 0, 1, 1).data], raw: [77, 179, 102] };
    });
    const dist = (p, q) => Math.max(...[0, 1, 2].map(i => Math.abs(p[i] - q[i])));
    expect(dist(expected, raw)).toBeGreaterThan(10);
    if (r.colourManaged) {
      // Within JPEG error of the managed value, and clearly not the raw P3 numbers.
      expect(dist(decoded, expected)).toBeLessThanOrEqual(6);
      expect(dist(decoded, raw)).toBeGreaterThan(10);
      expect(r.warnings).toEqual([]);
    } else {
      // Firefox ignores the profile; the result must say so (spec 1.9).
      expect(dist(decoded, raw)).toBeLessThanOrEqual(6);
      expect(r.warnings.join(' ')).toContain('does not apply colour profiles');
    }
  });

  test('Adobe RGB file is colour-managed into sRGB @compress', async ({ page }) => {
    // Band 2 of the fixture holds the raw Adobe RGB values 77, 179, 102.
    const r = await analyze(page, adobe, adobe, { samplePoints: [[120, 70]] });
    expect(r.status).toBe('ready');
    const decoded = r.samples[0].original;
    const expected = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d', { colorSpace: 'srgb' });
      ctx.fillStyle = `color(a98-rgb ${77 / 255} ${179 / 255} ${102 / 255})`;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    });
    const raw = [77, 179, 102];
    const dist = (p, q) => Math.max(...[0, 1, 2].map(i => Math.abs(p[i] - q[i])));
    expect(dist(expected, raw)).toBeGreaterThan(10);
    if (r.colourManaged) {
      expect(dist(decoded, expected)).toBeLessThanOrEqual(6);
      expect(r.warnings).toEqual([]);
    } else {
      expect(dist(decoded, raw)).toBeLessThanOrEqual(6);
      expect(r.warnings.join(' ')).toContain('does not apply colour profiles');
    }
  });

  for (let k = 1; k <= 8; k++) {
    test(`EXIF orientation ${k} decodes upright, applied once @compress`, async ({ page }) => {
      const r = await analyze(page, orient(k), upright);
      expect(r.status).toBe('ready');
      expect([r.width, r.height]).toEqual([96, 64]);
      // JPEG error alone stays below 3 on average. A missing or doubled
      // transform moves whole colour quadrants and gives a mean error above 40.
      expect(r.stats.meanAbsError).toBeLessThan(3);
    });
  }

  test('transparent PNG: alpha detected, black composite policy @compress', async ({ page }) => {
    const r = await analyze(page, alpha, alpha);
    expect(r.status).toBe('ready');
    expect(r.stats.hasAlpha).toBe(true);
    expect(r.stats.rgbPolicy).toBe('composite over black');
    expect(r.stats.exactPixelPct).toBe(100);
  });

  test('different sizes are not comparable and get no statistics @compress', async ({ page }) => {
    const r = await analyze(page, scene, p3);
    expect(r.status).toBe('not-comparable');
    expect(r.reason).toContain('960×640');
    expect(r.stats).toBeUndefined();
  });

  test('area above the limit is refused before decoding @compress', async ({ page }) => {
    const r = await analyze(page, scene, scene, { area: 960 * 640, areaLimit: 100_000 });
    expect(r.status).toBe('too-large');
    expect(r.reason).toBe('Too large for this browser');
    expect(r.timings).toBeUndefined();
  });
});

test.describe('in the app', () => {
  const container = page => page.locator('#comparison-container');

  async function openWizard(page, paths) {
    await addFilesInOrder(page, paths);
    await page.click('#start-wizard-btn');
    await expect(page.locator('#view-wizard')).toHaveClass(/active/);
  }

  test('candidate is analysed against the original @compress', async ({ page }) => {
    await openWizard(page, [scene]);
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
    await expect(container(page)).toHaveAttribute('data-analysis-key', /^\d+:1$/);
  });

  test('EXIF orientation 6 original and its upright candidate align @compress', async ({ page }) => {
    // The candidate has upright pixels and orientation 1. If either decode
    // rotated twice or not at all, the sizes would differ.
    await openWizard(page, [orient6]);
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
  });

  test('EXIF orientations 1, 3, 5 and 8: each candidate scores like the upright one @compress', async ({ page }) => {
    // The candidate is encoded from the displayed pixels with orientation 1.
    // If the encoder or the analysis applied the tag twice, or not at all,
    // the candidate would no longer match its original and the score would
    // fall far below the orientation 1 score.
    await openWizard(page, [1, 3, 5, 8].map(orient));
    const scores = [];
    for (let i = 0; i < 4; i++) {
      await expect(page.locator('#wizard-file-name')).toHaveText(`orient_${[1, 3, 5, 8][i]}.jpg`);
      await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
      const text = await page.locator('#analysis-score').textContent();
      scores.push(Number(text.match(/SSIMULACRA 2 ([\d.]+)\/100/)[1]));
      await page.locator('#wizard-file-name').click();
      await page.keyboard.press(' ');
    }
    for (const score of scores) expect(Math.abs(score - scores[0])).toBeLessThan(5);
  });

  test('image above the canvas limit shows "Too large for this browser" and is not encoded @compress', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('compressor-test-area-limit', '100000');
      const post = Worker.prototype.postMessage;
      window.__compressRequests = 0;
      Worker.prototype.postMessage = function (msg, ...rest) {
        if (msg && msg.action === 'compress') window.__compressRequests++;
        return post.call(this, msg, ...rest);
      };
    });
    await openWizard(page, [scene]);
    await expect(page.locator('#size-compressed')).toHaveText('Too large for this browser');
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'unavailable');
    await expect(container(page)).toHaveAttribute('data-analysis-reason', 'Too large for this browser');
    // Let the 300 ms prefetch timer pass as well.
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__compressRequests)).toBe(0);
  });
});
