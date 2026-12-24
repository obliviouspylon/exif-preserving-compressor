// Compressed files must hold the original's own colour values under the
// original's own profile. If a browser converted the colours while decoding,
// the profile would no longer describe them.
//
// The comparison takes the colour profile out of both files first. A picture
// without one is not converted, so its pixels are the values in the file.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fixturePath } from '../helpers/browser.js';
import { chunk, makePng } from '../helpers/png-writer.js';
import { readChunks, withChunks } from '../../static/js/webp/container.js';

// Sharp edges between saturated bands move a tile by up to 8 of 255. A colour
// conversion moves whole bands by about 77, and the mean by 6 or more.
const MAX_TILE = 12;
const MAX_MEAN = 1;

const JPEG = 'image/jpeg';
const PNG = 'image/png';
const WEBP = 'image/webp';

const p3 = readFileSync(fixturePath('viewer', 'p3_scene.jpg'));
const adobe = readFileSync(fixturePath('viewer', 'adobe_rgb_scene.jpg'));

// The segments between a JPEG's start and its image data, as [marker, bytes].
function jpegParts(bytes) {
  const segments = [];
  let i = 2;
  while (bytes[i + 1] !== 0xda) {
    const end = i + 2 + bytes.readUInt16BE(i + 2);
    segments.push(bytes.subarray(i, end));
    i = end;
  }
  return { segments, image: bytes.subarray(i) };
}
const isIcc = s => s[1] === 0xe2 && s.toString('latin1', 4, 15) === 'ICC_PROFILE';
const iccOf = jpeg => Buffer.concat(jpegParts(jpeg).segments.filter(isIcc).map(s => s.subarray(18)));

// The file without its colour profile and its other metadata.
function bare(bytes) {
  if (bytes[0] === 0xff) {
    const { segments, image } = jpegParts(bytes);
    return Buffer.concat([bytes.subarray(0, 2), ...segments.filter(s => !isIcc(s) && s[1] !== 0xe1), image]);
  }
  if (bytes[0] === 0x52) return Buffer.from(withChunks(new Uint8Array(bytes), []));
  const out = [bytes.subarray(0, 8)];
  for (let i = 8; i < bytes.length;) {
    const end = i + 12 + bytes.readUInt32BE(i);
    if (['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(bytes.toString('latin1', i + 4, i + 8))) out.push(bytes.subarray(i, end));
    i = end;
  }
  return Buffer.concat(out);
}

const send = (bytes, type) => ({ b64: Buffer.from(bytes).toString('base64'), type });

// Runs in the page: small helpers for bytes and pixels.
async function prepare(page) {
  await page.goto('/');
  await page.evaluate(() => {
    window.toBlob = async ({ b64, type }) => new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type });
    window.toBase64 = async blob => {
      let s = '';
      for (const b of new Uint8Array(await blob.arrayBuffer())) s += String.fromCharCode(b);
      return btoa(s);
    };
    window.pixels = async file => {
      const image = await createImageBitmap(await window.toBlob(file));
      const c = new OffscreenCanvas(image.width, image.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(image, 0, 0);
      return { width: image.width, height: image.height, data: ctx.getImageData(0, 0, image.width, image.height).data };
    };
    // The mean of each colour in 10 x 10 tiles, which hides the noise of the
    // compression but not a colour that moved.
    window.tileShift = async (first, second) => {
      const [a, b] = [await window.pixels(first), await window.pixels(second)];
      if (a.width !== b.width || a.height !== b.height) return { size: [a.width, a.height, b.width, b.height] };
      let max = 0;
      let sum = 0;
      let n = 0;
      for (let y = 0; y < a.height; y += 10) for (let x = 0; x < a.width; x += 10) for (let ch = 0; ch < 3; ch++) {
        let d = 0;
        let count = 0;
        for (let v = y; v < Math.min(y + 10, a.height); v++) for (let u = x; u < Math.min(x + 10, a.width); u++, count++) {
          const i = (v * a.width + u) * 4 + ch;
          d += a.data[i] - b.data[i];
        }
        const shift = Math.abs(d / count);
        max = Math.max(max, shift);
        sum += shift;
        n++;
      }
      return { mean: sum / n, max };
    };
  });
}

const raw = (page, source, type) => page.evaluate(async file => Array.from((await window.pixels(file)).data), send(bare(source), type));

// The same picture and profile as a PNG, and as a WebP where the browser can
// write one.
async function asPng(page, source, before) {
  const data = await raw(page, source, JPEG);
  const rows = Array.from({ length: 200 }, (_, y) => Buffer.from(Array.from({ length: 320 }, (_, x) => data.slice((y * 320 + x) * 4, (y * 320 + x) * 4 + 3)).flat()));
  return Buffer.from(makePng(320, 200, 2, 8, rows, { before }));
}
async function asWebp(page, source) {
  const b64 = await page.evaluate(async file => {
    const { width, height, data } = await window.pixels(file);
    const c = new OffscreenCanvas(width, height);
    c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
    const blob = await c.convertToBlob({ type: 'image/webp', quality: 1 });
    return blob.type === 'image/webp' ? window.toBase64(blob) : null;
  }, send(bare(source), JPEG));
  return b64 && Buffer.from(withChunks(new Uint8Array(Buffer.from(b64, 'base64')), [{ fourcc: 'ICCP', data: new Uint8Array(iccOf(source)) }]));
}

// The app's own worker makes the file, as it does for the wizard.
async function compress(page, source, type, { target = type, encoder = 'browser' } = {}) {
  const b64 = await page.evaluate(async ({ file, target, encoder }) => {
    const { WorkerClient } = await import('./js/worker-client.js');
    const client = new WorkerClient();
    const blob = await window.toBlob(file);
    const { originalSegments } = await client.run('extract_metadata', { file: blob, name: 'x' });
    const out = await client.run('compress', {
      file: blob, quality: 95, originalSegments, type: target, sourceType: file.type,
      convert: target === file.type ? null : { target, background: null }, encoder,
    });
    return window.toBase64(out);
  }, { file: send(source, type), target, encoder });
  return Buffer.from(b64, 'base64');
}

const profileOf = bytes => (bytes[0] === 0xff ? iccOf(bytes) : Buffer.from(readChunks(new Uint8Array(bytes)).find(c => c.fourcc === 'ICCP')?.data ?? []));

const shift = (page, a, aType, b, bType) => page.evaluate(([x, y]) => window.tileShift(x, y), [send(a, aType), send(b, bType)]);

for (const [name, source] of [['Display P3', p3], ['Adobe RGB', adobe]]) {
  test(`${name}: every kind of output keeps the original's colour values and profile @compress`, async ({ page, browserName }) => {
    await prepare(page);
    const icc = iccOf(source);
    expect(icc.length).toBeGreaterThan(100);
    const png = await asPng(page, source, [chunk('iCCP', Buffer.concat([Buffer.from('p\0\0', 'latin1'), deflateSync(icc)]))]);
    const webp = await asWebp(page, source);
    const cases = [
      ['JPEG', source, JPEG, {}],
      ['JPEG with MozJPEG', source, JPEG, { encoder: 'mozjpeg' }],
      ['PNG to JPEG', png, PNG, { target: JPEG }],
      ['PNG to JPEG with MozJPEG', png, PNG, { target: JPEG, encoder: 'mozjpeg' }],
      ...(webp ? [['PNG to WebP', png, PNG, { target: WEBP }], ['WebP', webp, WEBP, {}]] : []),
    ];
    for (const [label, original, type, options] of cases) {
      const out = await compress(page, original, type, options);
      const r = await shift(page, bare(original), type, bare(out), options.target ?? type);
      expect(r.max, `${label}: ${JSON.stringify(r)}`).toBeLessThan(MAX_TILE);
      expect(r.mean, label).toBeLessThan(MAX_MEAN);
      expect(profileOf(out).equals(icc), `${label}: profile`).toBe(true);
    }
    // What a conversion looks like in this comparison. Firefox does not
    // convert when it decodes this way.
    if (browserName === 'chromium') expect((await shift(page, bare(source), JPEG, source, JPEG)).mean).toBeGreaterThan(5);
  });
}

// The conversion dialog says such a file is read as sRGB, so its values stay.
test('a PNG with a gamma value and no profile keeps its colour values @compress', async ({ page }) => {
  await prepare(page);
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(100000); // linear light, far from sRGB
  const png = await asPng(page, p3, [chunk('gAMA', gamma)]);
  for (const target of [JPEG, ...(await asWebp(page, p3) ? [WEBP] : [])]) {
    const r = await shift(page, bare(png), PNG, await compress(page, png, PNG, { target }), target);
    expect(r.max, `${target}: ${JSON.stringify(r)}`).toBeLessThan(MAX_TILE);
    expect(r.mean, target).toBeLessThan(MAX_MEAN);
  }
});
