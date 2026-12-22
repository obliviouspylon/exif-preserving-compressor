// Data after the main image, such as an Ultra HDR gain map and a phone maker's
// trailer, survives compression. Extra images are turned with the photo when
// its EXIF orientation is not upright. Browser-only mode.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, waitForQueueReady } from '../helpers/browser.js';
import { exifOrientation, jpegSize, xmpText } from '../helpers/image-meta.js';
import { gainMapJpeg, mpfImages, ultraHdr } from '../helpers/ultra-hdr.js';
import { readZip } from '../helpers/zip.js';

const scene = readFileSync(fixturePath('viewer', 'scene.jpg')); // 960 x 640
const gain = gainMapJpeg(scene);
const trailer = Buffer.from('SEFH some phone data SEFT', 'latin1');

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const gainOf = buf => {
  const [, g] = mpfImages(buf);
  return buf.subarray(g.start, g.start + g.size);
};

test('an upright Ultra HDR photo keeps its gain map and trailer byte for byte in the ZIP @compress', async ({ page }) => {
  const original = ultraHdr(scene, gain, { trailer });
  await page.goto('/');
  await page.setInputFiles('#files-input', { name: 'hdr.jpg', mimeType: 'image/jpeg', buffer: original });
  await waitForQueueReady(page);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-zip-btn')]);
  const [entry] = readZip(readFileSync(await download.path()));
  const out = Buffer.from(entry.data);
  expect(out.subarray(mpfImages(out)[0].size).equals(original.subarray(mpfImages(original)[0].size))).toBe(true);
  expect(gainOf(out).equals(gain)).toBe(true);
});

// Runs the compression worker directly and returns the compressed file.
async function compress(page, input) {
  const result = await page.evaluate(async b64 => {
    const file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'hdr.jpg', { type: 'image/jpeg' });
    const worker = new Worker('worker.js');
    const run = (id, action, payload) => new Promise((resolve, reject) => {
      worker.onmessage = e => (e.data.success ? resolve(e.data.result) : reject(new Error(e.data.error)));
      worker.postMessage({ id, action, payload });
    });
    const { originalSegments } = await run(1, 'extract_metadata', { file, name: file.name, type: file.type });
    const blob = await run(2, 'compress', { file, quality: 90, originalSegments, type: 'image/jpeg', sourceType: 'image/jpeg' });
    worker.terminate();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }, input.toString('base64'));
  return Buffer.from(result, 'base64');
}

// The same picture is the photo and the gain map. The browser turns the
// photo and the worker turns the gain map, so they must still match.
test('the gain map turns with the photo for all eight orientations @compress', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  for (let orientation = 1; orientation <= 8; orientation++) {
    const out = await compress(page, ultraHdr(scene, gain, { orientation, trailer }));
    expect(out.subarray(-trailer.length).equals(trailer)).toBe(true);
    const turned = gainOf(out);
    expect(exifOrientation(out), `orientation ${orientation}`).toBe(1);
    expect(jpegSize(turned)).toEqual(orientation >= 5 ? { width: 640, height: 960 } : { width: 960, height: 640 });
    expect(xmpText(turned)).toContain('hdrgm:GainMapMax="2.3"');
    expect(xmpText(out)).toContain(`Item:Length="${turned.length}"`);
    if (orientation === 1) expect(turned.equals(gain)).toBe(true);
    const difference = await page.evaluate(async ([a, b]) => {
      const pixels = async b64 => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const [x, y] = [await pixels(a), await pixels(b)];
      if (x.length !== y.length) return Infinity;
      let sum = 0;
      for (let i = 0; i < x.length; i++) sum += Math.abs(x[i] - y[i]);
      return sum / x.length;
    }, [out.subarray(0, mpfImages(out)[0].size).toString('base64'), turned.toString('base64')]);
    expect(difference, `orientation ${orientation}`).toBeLessThan(3);
  }
});

test('a gain map that cannot be decoded does not stop a rotated photo and is copied as it is @compress', async ({ page }) => {
  await page.goto('/');
  const broken = Buffer.concat([gain.subarray(0, 2), Buffer.from('not an image any more')]);
  const out = await compress(page, ultraHdr(scene, broken, { orientation: 6, trailer }));
  expect(jpegSize(out)).toEqual({ width: 640, height: 960 });
  expect(gainOf(out).equals(broken)).toBe(true);
  const size = await page.evaluate(async b64 => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
    return [bitmap.width, bitmap.height];
  }, out.toString('base64'));
  expect(size).toEqual([640, 960]);
});
