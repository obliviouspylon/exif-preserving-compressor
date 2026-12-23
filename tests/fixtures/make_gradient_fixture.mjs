// Writes viewer/gradient_800.jpg: the sample photo at 800 x 490. It scores
// high enough for the optimizer to recommend a quality, like the sample, and a
// search on it takes a fraction of the time.
//
//   node scripts/local-env.mjs node tests/fixtures/make_gradient_fixture.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const sample = readFileSync(new URL('../../static/samples/mesh-gradient-2000x1225.jpg', import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage();
const b64 = await page.evaluate(async data => {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))]));
  const canvas = document.createElement('canvas');
  canvas.width = 800;
  canvas.height = 490;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, 800, 490);
  return canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
}, sample.toString('base64'));
await browser.close();
writeFileSync(new URL('viewer/gradient_800.jpg', import.meta.url), Buffer.from(b64, 'base64'));
