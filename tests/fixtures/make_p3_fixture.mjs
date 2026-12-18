// Generates tests/fixtures/viewer/p3_scene.jpg: a JPEG with a Display P3 ICC
// profile and saturated colours outside sRGB. Pillow cannot build a Display
// P3 profile, so Chromium encodes it from a display-p3 canvas.
//
//   node scripts/local-env.mjs node tests/fixtures/make_p3_fixture.mjs
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = fileURLToPath(new URL('./viewer/p3_scene.jpg', import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage();
const base64 = await page.evaluate(async () => {
  const w = 320;
  const h = 200;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { colorSpace: 'display-p3' });
  // Mid-saturation P3 bands, whose sRGB values differ from the raw P3
  // values, then full primaries and a grey ramp.
  const bands = ['0.8 0.4 0.2', '0.3 0.7 0.4', '0.2 0.4 0.8', '1 0 0', '0 1 0', '0 0 1'];
  bands.forEach((c, i) => {
    ctx.fillStyle = `color(display-p3 ${c})`;
    ctx.fillRect(Math.round((i * w) / bands.length), 0, Math.ceil(w / bands.length), 140);
  });
  for (let x = 0; x < w; x++) {
    const v = x / (w - 1);
    ctx.fillStyle = `color(display-p3 ${v} ${v} ${v})`;
    ctx.fillRect(x, 140, 1, 60);
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
});
await browser.close();

const data = Buffer.from(base64, 'base64');
if (!data.includes(Buffer.from('ICC_PROFILE'))) {
  throw new Error('Chromium did not embed an ICC profile');
}
writeFileSync(out, data);
console.log(`p3_scene.jpg: ${data.length} bytes`);
