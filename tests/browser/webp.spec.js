// WebP files in the compressor: opened, compressed with their metadata, and
// replaced in Immich. The browser under test makes the WebP itself, and a
// browser that cannot write WebP has to say so.
import { test, expect } from '../helpers/tagged-user-agent.js';
import { readFileSync } from 'node:fs';
import { fixturePath, waitForQueueReady } from '../helpers/browser.js';
import { readZip } from '../helpers/zip.js';
import { startMockImmich, defaultLibrary, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { readInfo, webpDifference, withChunks } from '../../static/js/webp/container.js';

test.describe.configure({ timeout: 120_000 });

// EXIF with orientation 6, which the compressed file must keep as it is.
const exif = Buffer.from('4d4d002a00000008000101120003000000010006000000000000', 'hex');
const xmp = Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');

// A photo-like 640 x 400 picture at high quality, or null where the browser
// cannot encode WebP.
async function makeWebp(page) {
  const text = await page.evaluate(() => {
    const c = document.createElement('canvas');
    [c.width, c.height] = [640, 400];
    const ctx = c.getContext('2d');
    const image = ctx.createImageData(640, 400);
    let seed = 7;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (seed * 48271) % 2147483647;
      const [x, y] = [(i / 4) % 640, Math.floor(i / 2560)];
      const v = 120 + 60 * Math.sin(x / 40) + 40 * Math.cos(y / 25) + (seed % 12);
      image.data.set([v, v * 0.8, 255 - v, 255], i);
    }
    ctx.putImageData(image, 0, 0);
    return c.toDataURL('image/webp', 0.97);
  });
  if (!text.startsWith('data:image/webp')) return null;
  return Buffer.from(withChunks(new Uint8Array(Buffer.from(text.split(',')[1], 'base64')), [{ fourcc: 'EXIF', data: exif }, { fourcc: 'XMP ', data: xmp }]));
}

const accept = async page => {
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 60_000 });
  await expect(page.locator('#accept-compressed-btn')).toBeEnabled({ timeout: 60_000 });
};

test('a WebP is compressed and optimized as WebP, with its metadata @compress', async ({ page }) => {
  await page.goto('/');
  const made = await makeWebp(page);
  test.skip(!made, 'This browser cannot encode WebP');
  await page.setInputFiles('#files-input', { name: 'photo.webp', mimeType: 'image/webp', buffer: made });
  await waitForQueueReady(page);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#quality-label')).toHaveText('WebP quality');
  await expect(page.locator('#webp-note')).toContainText('lossy already');
  await expect(page.locator('#format-group')).toBeHidden();
  await accept(page);
  await page.locator('#optimize-btn').click();
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended', { timeout: 60_000 });
  await accept(page);
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-zip-btn')]);
  const [file] = readZip(Buffer.concat(await (await download.createReadStream()).toArray()));
  expect(file.name).toBe('photo.webp');
  expect(file.data.length).toBeLessThan(made.length * 0.9);
  expect(webpDifference(new Uint8Array(made), new Uint8Array(file.data))).toBe(null);
  expect(readInfo(new Uint8Array(file.data))).toMatchObject({ width: 640, height: 400 });
});

test('a browser that cannot write WebP says so, and an animated WebP is left alone', async ({ page, browserName }) => {
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (type, ...rest) { return real.call(this, type === 'image/webp' ? 'image/png' : type, ...rest); };
  });
  const still = readFileSync(fixturePath('phase0', 'real.webp'));
  const animated = Buffer.from(withChunks(new Uint8Array(still), [{ fourcc: 'ANIM', data: new Uint8Array(6) }]));
  for (const [name, buffer, note, reason] of [['still.webp', still, 'lossy already', 'cannot encode WebP'], ['moving.webp', animated, 'is animated', 'Animated WebP']]) {
    await page.goto('/');
    await page.setInputFiles('#files-input', { name, mimeType: 'image/webp', buffer });
    await waitForQueueReady(page);
    await page.click('#start-wizard-btn');
    await expect(page.locator('#webp-note')).toContainText(note);
    await page.locator('#optimize-btn').click();
    await expect(page.locator('#optimizer-status')).toContainText(reason, { timeout: 30_000 });
    // The change above does not reach the worker, so only WebKit fails there too.
    if (name === 'moving.webp' || browserName === 'webkit') await expect(page.locator('#accept-compressed-btn')).toBeDisabled();
  }
  await expect(page.locator('#comparison-container')).not.toHaveAttribute('data-analysis-status', 'ready');
});

test('a WebP in Immich is replaced, and opened again it is marked as compressed before @compress', async ({ page }) => {
  await page.goto('/');
  const made = await makeWebp(page);
  test.skip(!made, 'This browser cannot encode WebP');
  const mock = await startMockImmich({
    uploads: true,
    library: { ...defaultLibrary(), assets: [{ n: 60, name: 'photo.webp', bytes: made, mime: 'image/webp', taken: '2024-05-18T09:00:00.000Z', albums: [1], description: 'Kept' }] },
    keys: { full: { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', 'asset.copy', 'asset.update', 'tag.asset', 'album.update', 'sharedLink.read', 'face.update', 'face.create', 'asset.delete'] } },
  });
  const photo = await startPhotoServer(mock.origin);
  try {
    const open = async () => {
      await page.goto(`${photo.origin}/`);
      await page.getByRole('tab', { name: 'Immich library' }).click();
      await page.getByRole('radio', { name: /^Replace originals/ }).check();
      await page.locator('#immich-api-key').fill('full');
      await page.getByRole('button', { name: 'Test and connect' }).click();
      await page.getByRole('button', { name: 'Open library' }).click();
      await page.getByRole('checkbox', { name: 'Select photo.webp', exact: true }).check();
      await page.getByRole('button', { name: 'Open in compressor' }).click();
    };
    await open();
    await expect(page.locator('#webp-note')).toContainText('lossy already');
    await accept(page);
    await page.click('#accept-compressed-btn');
    await page.click('#complete-wizard-btn');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await page.locator('#run-dialog').getByRole('button', { name: /^Replace/ }).click();
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 60_000 });
    const kept = mock.state.assets.find(a => !a.dto.isTrashed);
    expect([kept.dto.originalFileName, kept.dto.originalMimeType, kept.dto.exifInfo.description]).toEqual(['photo.webp', 'image/webp', 'Kept']);
    expect(webpDifference(new Uint8Array(made), new Uint8Array(kept.bytes))).toBe(null);
    await open();
    await expect(page.locator('#webp-note')).toContainText('has compressed this photo before');
  } finally {
    await photo.close();
    await mock.close();
  }
});
