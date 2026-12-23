// The MozJPEG setting: which photos it applies to, what it produces and what
// happens when it cannot load.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { addFilesInOrder, compressInWorker, fixturePath, imageDifference, skipCompressTestsWithoutWorkerCanvas, openSummaryDetails } from '../helpers/browser.js';
import { jpegSegments } from '../helpers/image-meta.js';
import { readZip } from '../helpers/zip.js';

const scene = fixturePath('viewer', 'scene.jpg');
const second = fixturePath('viewer', 'p3_scene.jpg');
const png = fixturePath('viewer', 'alpha_scene.png');
const container = page => page.locator('#comparison-container');
const box = page => page.locator('#use-mozjpeg');
const ready = page => expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

// MozJPEG writes progressive files (SOF2), the canvas encoders do not.
function isProgressive(buf) {
  for (let p = 2; p < buf.length;) {
    if (buf[p + 1] === 0xc2) return true;
    if (buf[p + 1] === 0xc0 || buf[p + 1] === 0xda) return false;
    p += 2 + buf.readUInt16BE(p + 2);
  }
  return false;
}

async function open(page, files) {
  await addFilesInOrder(page, files);
  await page.click('#start-wizard-btn');
  await ready(page);
}

async function toggle(page, on) {
  const before = await container(page).getAttribute('data-analysis-key');
  await box(page).setChecked(on);
  await expect(container(page)).not.toHaveAttribute('data-analysis-key', before, { timeout: 30_000 });
  await ready(page);
}

async function finish(page) {
  await page.click('#complete-wizard-btn');
  const save = async button => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click(button)]);
    return readFileSync(await download.path());
  };
  await openSummaryDetails(page);
  return { zip: readZip(await save('#download-zip-btn')), csv: (await save('#download-report-btn')).toString('utf8') };
}

test('MozJPEG output shows the same picture, keeps every segment and is smaller @compress', async ({ page }) => {
  await page.goto('/');
  for (const path of [scene, second]) {
    const input = readFileSync(path);
    const browser = await compressInWorker(page, input, { quality: 80 });
    const moz = await compressInWorker(page, input, { quality: 80, encoder: 'mozjpeg' });
    expect(isProgressive(moz)).toBe(true);
    expect(isProgressive(browser)).toBe(false);
    expect(moz.length).toBeLessThan(browser.length);
    const app = buf => jpegSegments(buf).filter(s => s.marker >= 0xe0).map(s => s.data.toString('base64'));
    expect(app(moz)).toEqual(app(browser));
    expect(await imageDifference(page, input, moz)).toBeLessThan(6);
  }
});

test('the setting is off at first, covers undecided photos, spares accepted ones and is remembered @compress', async ({ page }) => {
  await open(page, [scene, second]);
  await expect(box(page)).not.toBeChecked();
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('p3_scene.jpg');
  await ready(page);
  await toggle(page, true);
  await page.click('#accept-compressed-btn');

  // The first photo was accepted before: still the browser's file.
  await page.click('#prev-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  await expect(box(page)).not.toBeChecked();
  const { zip, csv } = await finish(page);
  expect(zip.map(e => [e.name, isProgressive(Buffer.from(e.data))])).toEqual([['scene.jpg', false], ['p3_scene.jpg', true]]);
  const [header, ...rows] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  expect(header.endsWith(',jpegEncoder')).toBe(true);
  expect(rows.map(r => r.split(',').pop())).toEqual(['browser', 'mozjpeg']);

  await page.reload();
  await open(page, [scene]);
  await expect(box(page)).toBeChecked();
});

test('switching back discards the approval of a MozJPEG file on screen @compress', async ({ page }) => {
  await open(page, [scene]);
  await toggle(page, true);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/active|selected/);
  await toggle(page, false);
  await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/active|selected/);
});

test('the optimizer searches with MozJPEG and its file is the one shown @compress', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, [fixturePath('../../static/samples', 'mesh-gradient-2000x1225.jpg')]);
  await toggle(page, true);
  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended', { timeout: 90_000 });
  await page.click('#accept-compressed-btn');
  const { zip, csv } = await finish(page);
  expect(isProgressive(Buffer.from(zip[0].data))).toBe(true);
  expect(csv).toContain('mozjpeg|jsquash-jpeg-1.6.0|4:2:0');
});

test('MozJPEG has its own quality limit, and the browser encoder keeps its own @compress', async ({ page }) => {
  await open(page, [scene]);
  const slider = page.locator('#wizard-quality-slider');
  await toggle(page, true);
  await expect(page.locator('#quality-cap')).toHaveText('90');
  await expect(slider).toHaveAttribute('max', '90');
  await expect(page.locator('#optimizer-policy-summary')).toContainText('quality 40 to 90');
  await page.click('#optimizer-settings summary');
  await page.fill('#opt-max-quality', '88');
  await page.locator('#opt-max-quality').dispatchEvent('change');
  await expect(page.locator('#optimizer-policy-summary')).toContainText('quality 40 to 88');
  await slider.fill('89');
  await ready(page);
  await toggle(page, false);
  await expect(page.locator('#optimizer-policy-summary')).toContainText('quality 40 to 85');
  await expect(slider).toHaveAttribute('max', '85');
  await expect(slider).toHaveValue('85');
  await expect(page.locator('#allow-above-85')).not.toBeChecked();
  await toggle(page, true);
  await expect(page.locator('#optimizer-policy-summary')).toContainText('quality 40 to 88');
});

test('a changed encoder drops the optimizer result @compress', async ({ page }) => {
  await open(page, [scene]);
  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'no-qualifying-result', { timeout: 60_000 });
  await toggle(page, true);
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'none');
});

test('a PNG shows the setting only when converted to JPEG, and then uses it @compress', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('compressor-jpeg-encoder', 'mozjpeg'));
  await open(page, [png]);
  await expect(page.locator('#mozjpeg-row')).toBeHidden();
  await page.selectOption('#output-format', 'image/jpeg');
  await page.click('#convert-confirm-btn');
  await expect(page.locator('#mozjpeg-row')).toBeVisible();
  await expect(box(page)).toBeChecked();
  await ready(page);
  await page.click('#accept-compressed-btn');
  const { zip } = await finish(page);
  expect(isProgressive(Buffer.from(zip[0].data))).toBe(true);
});

test('when MozJPEG cannot load, the photo says so and the browser encoder still works @compress', async ({ page }) => {
  await page.context().route('**/mozjpeg_enc.wasm', route => route.abort());
  await open(page, [scene]);
  await box(page).setChecked(true);
  await expect(page.locator('#size-compressed')).toHaveText('Compression failed', { timeout: 30_000 });
  await expect(page.locator('#analysis-row')).toContainText('MozJPEG could not');
  await box(page).setChecked(false);
  await expect(page.locator('#size-compressed')).toHaveText(/(Bytes|KB|MB) \(/, { timeout: 30_000 });
});
