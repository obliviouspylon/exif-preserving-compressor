// M06: a rotated photo is stored upright, and its size tags and built-in
// thumbnail follow. The camera tags stay byte for byte. Browser-only mode.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { compressInWorker, fixturePath, imageDifference, skipCompressTestsWithoutWorkerCanvas } from '../helpers/browser.js';
import { exifSegment, withSegments, xmpSizeSegment } from '../helpers/exif-writer.js';
import { exifIfd0, jpegSegments, jpegSize } from '../helpers/image-meta.js';

const scene = readFileSync(fixturePath('viewer', 'scene.jpg')); // 960 x 640

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

// The scene at 192 x 128, made by the browser under test.
async function sceneThumbnail(page) {
  const b64 = await page.evaluate(async data => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, 192, 128);
    return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, scene.toString('base64'));
  return withSegments(Buffer.from(b64, 'base64'), []);
}

function thumbnailOf(jpeg) {
  const exif = jpegSegments(jpeg).find(s => s.marker === 0xe1 && s.data.toString('latin1', 0, 4) === 'Exif').data.subarray(6);
  const ifd1 = 200;
  const tags = {};
  for (let i = 0; i < exif.readUInt16LE(ifd1); i++) {
    const e = ifd1 + 2 + i * 12;
    tags[exif.readUInt16LE(e)] = exif.readUInt16LE(e + 2) === 3 ? exif.readUInt16LE(e + 8) : exif.readUInt32LE(e + 8);
  }
  return { tags, bytes: exif.subarray(tags[0x0201], tags[0x0201] + tags[0x0202]) };
}

for (const encoder of ['browser', 'mozjpeg']) test(`size tags and thumbnail match the upright photo for all eight orientations, ${encoder} encoder @compress`, async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/');
  const thumbnail = await sceneThumbnail(page);
  for (let orientation = 1; orientation <= 8; orientation++) {
    const input = withSegments(scene, [
      exifSegment({ orientation, width: 960, height: 640, thumbnail, thumbnailSize: [192, 128] }),
      xmpSizeSegment(960, 640),
    ]);
    const out = await compressInWorker(page, input, { encoder });
    const sideways = orientation >= 5;
    const [width, height] = sideways ? [640, 960] : [960, 640];
    expect(jpegSize(out), `orientation ${orientation}`).toEqual({ width, height });
    const segments = jpegSegments(out).filter(s => s.marker === 0xe1);
    expect(segments[1].data.equals(xmpSizeSegment(width, height).subarray(4))).toBe(true);
    const thumb = thumbnailOf(out);
    expect([thumb.tags[0x0100], thumb.tags[0x0101]]).toEqual(sideways ? [128, 192] : [192, 128]);
    expect(jpegSize(thumb.bytes)).toEqual(sideways ? { width: 128, height: 192 } : { width: 192, height: 128 });
    // Everything before the thumbnail is what an upright camera would write:
    // the same camera tags, the new sizes, orientation 1.
    const upright = exifSegment({ orientation: 1, width, height, thumbnail: thumb.bytes, thumbnailSize: sideways ? [128, 192] : [192, 128] });
    expect(segments[0].data.subarray(0, 600).equals(upright.subarray(4, 604))).toBe(true);
    expect(exifIfd0(out).get(0x0110)).toBe('TestCam 5000');
    if (orientation === 1) expect(thumb.bytes.equals(thumbnail)).toBe(true);
    // The thumbnail shows the same picture as the photo.
    expect(await imageDifference(page, out, thumb.bytes), `orientation ${orientation}`).toBeLessThan(8);
  }
});
