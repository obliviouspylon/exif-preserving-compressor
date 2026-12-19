// V07: results row, Advanced statistics, candidate identity, batch report.
import { test, expect } from '@playwright/test';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const container = page => page.locator('#comparison-container');
const stats = page => page.locator('#advanced-stats-list');

async function openScored(page, paths) {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#hotkeys-drawer')).toHaveClass(/open/);
  await page.click('#wizard-file-name');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
}

test('Results row: sizes, saving and score for the current candidate @compress', async ({ page }) => {
  await openScored(page, [scene]);
  await expect(page.locator('#analysis-sizes')).toHaveText(/^Original [\d.]+ KB → Candidate [\d.]+ KB · Saved \d+\.\d%$/);
  await expect(page.locator('#analysis-score')).toHaveText(/^SSIMULACRA 2 (>99\.9|\d+\.\d)\/100 [a-z ]+ · SSIM -?\d\.\d{4}$/);
});

test('Advanced statistics: values, identity, remembered open state, no new work @compress', async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.__messages = { compress: 0, analyze: 0 };
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (msg && msg.action === 'compress') window.__messages.compress++;
      if (msg && msg.type === 'analyze') window.__messages.analyze++;
      return post.call(this, msg, ...rest);
    };
  });
  await openScored(page, [scene]);
  await expect(stats(page)).toContainText('SHA-256', { timeout: 10_000 });
  const before = await page.evaluate(() => ({ ...window.__messages }));

  await expect(page.locator('#advanced-stats')).not.toHaveAttribute('open', '');
  await page.click('#advanced-stats summary');
  await expect(stats(page)).toBeVisible();
  const text = await stats(page).innerText();
  expect(text).toMatch(/SSIMULACRA 2\s+-?\d+\.\d{4} \(ssimulacra2-0\.5\.1\)/);
  expect(text).toMatch(/SSIM, raw\s+0\.\d{6} \(ssim-luma-v1\)/);
  expect(text).toMatch(/Scope\s+Full resolution, 960 × 640 px/);
  expect(text).toMatch(/Exact decoded pixels\s+[\d.]+%/);
  expect(text).toMatch(/Mean RGB error\s+[\d.]+ of 255/);
  expect(text).toMatch(/PSNR\s+[\d.]+ dB/);
  expect(text).toMatch(/Changed pixels above 2\/255/);
  expect(text).toMatch(/Alpha changes\s+No transparency/);
  expect(text).toMatch(/Candidate\s+generation 1, \d+ bytes, SHA-256 [0-9a-f]{16}…/);
  expect(await page.evaluate(() => ({ ...window.__messages }))).toEqual(before);

  await page.reload();
  await expect(page.locator('#advanced-stats')).toHaveAttribute('open', '');
});

test('Transparent PNG: both composite scores and the alpha policy are listed @compress', async ({ page }) => {
  await openScored(page, [alpha]);
  await page.click('#advanced-stats summary');
  const text = await stats(page).innerText();
  expect(text).toMatch(/SSIMULACRA 2 over black \/ white\s+100\.0000 \/ 100\.0000, lower one used/);
  expect(text).toMatch(/SSIM over black \/ white\s+1\.000000 \/ 1\.000000, lower one used/);
  expect(text).toMatch(/RGB statistics on\s+composite over black/);
  expect(text).toMatch(/Alpha changes\s+0 pixels, largest 0/);
});

test('Summary: similarity per image, score totals and a CSV report @compress', async ({ page }) => {
  await openScored(page, [scene, alpha]);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 2 of 2');
  await expect(container(page)).toHaveAttribute('data-analysis-status', /ready|scoring|pending/);
  await page.click('#accept-original-btn');
  await expect(page.locator('#complete-wizard-btn')).toBeVisible();
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);

  const rows = page.locator('#summary-table-body tr');
  await expect(rows.nth(0).locator('td').nth(4)).toHaveText(/^\d+\.\d\/100$/);
  await expect(rows.nth(1).locator('td').nth(4)).toHaveText('N/A');
  await expect(page.locator('#stats-mean-score')).toHaveText(/^-?\d+\.\d \(1 image\)$/);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#download-report-btn'),
  ]);
  expect(download.suggestedFilename()).toBe('compression-report.csv');
  const csv = await (await download.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf8'));
  const [header, first, second] = csv.trim().split('\r\n').map(l => l.split(','));
  const col = name => header.indexOf(name);
  expect(first[col('name')]).toBe('scene.jpg');
  expect(first[col('decision')]).toBe('accepted_compressed');
  expect(first[col('scope')]).toBe('full');
  expect(first[col('algorithm')]).toBe('ssimulacra2-0.5.1');
  expect(Number(first[col('ssimulacra2')])).toBeGreaterThan(0);
  expect(Number(first[col('ssimRaw')])).toBeGreaterThan(0);
  expect(first[col('candidateSha256')]).toMatch(/^[0-9a-f]{64}$/);
  expect(Number(first[col('finalBytes')])).toBe(Number(first[col('candidateBytes')]));
  expect(second[col('decision')]).toBe('accepted_original');
  expect(Number(second[col('finalBytes')])).toBe(Number(second[col('originalBytes')]));
});

test('Accept All Optimal waits for full-resolution scores @compress', async ({ page }) => {
  const orient6 = fixturePath('phase0', 'jpeg_orient6_xmp_attr.jpg');
  await addFilesInOrder(page, [scene, orient6]);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#hotkeys-drawer')).toHaveClass(/open/);
  await page.click('#wizard-file-name');
  page.on('dialog', d => d.accept());
  await page.click('#accept-all-optimal-btn');
  await expect(page.locator('#complete-wizard-btn')).toBeVisible({ timeout: 30_000 });
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#download-report-btn'),
  ]);
  const csv = await (await download.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf8'));
  const [header, ...lines] = csv.trim().split('\r\n').map(l => l.split(','));
  const col = name => header.indexOf(name);
  const compressed = lines.filter(l => l[col('decision')] === 'accepted_compressed');
  expect(compressed.length).toBeGreaterThan(0);
  for (const l of compressed) {
    expect(l[col('scope')]).toBe('full');
    expect(l[col('scoreStatus')]).toBe('ready');
    expect(l[col('candidateSha256')]).toMatch(/^[0-9a-f]{64}$/);
  }
});
