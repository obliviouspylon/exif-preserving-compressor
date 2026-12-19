// V08 release gate checks that do not fit an earlier ticket's spec.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

test('Nothing loads from another origin, and the self-hosted font is used @compress', async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin;
  const foreign = [];
  page.on('request', req => {
    const url = req.url();
    if (!url.startsWith(origin) && !url.startsWith('blob:') && !url.startsWith('data:')) foreign.push(url);
  });
  await addFilesInOrder(page, [scene]);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#comparison-mode-group [data-mode="difference"]');
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  expect(foreign).toEqual([]);
  const font = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      loaded: [...document.fonts].some(f => f.family.replace(/"/g, '') === 'Outfit' && f.status === 'loaded'),
      body: getComputedStyle(document.body).fontFamily,
    };
  });
  expect(font.body).toContain('Outfit');
  expect(font.loaded).toBe(true);
});

test('Damaged JPEGs get an explicit error, no score, and no score from the image before @compress', async ({ page, browserName }) => {
  const sceneBytes = readFileSync(scene);
  const files = [
    { name: 'a_scene.jpg', mimeType: 'image/jpeg', buffer: sceneBytes },
    // A valid JPEG start followed by junk, and a file cut off after 4 KB.
    { name: 'b_junk.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([sceneBytes.subarray(0, 20), Buffer.alloc(3000, 0x5a)]) },
    { name: 'c_cut.jpg', mimeType: 'image/jpeg', buffer: sceneBytes.subarray(0, 4000) },
  ];
  await page.goto('/');
  for (const [i, f] of files.entries()) {
    await page.setInputFiles('#files-input', f);
    await expect(page.locator('#queue-count')).toHaveText(`${i + 1} Photo${i ? 's' : ''}`);
  }
  await expect(page.locator('#upload-progress-container')).toBeHidden();
  await page.click('#start-wizard-btn');
  const container = page.locator('#comparison-container');
  await expect(container).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  for (const name of ['b_junk.jpg', 'c_cut.jpg']) {
    await page.locator('#wizard-file-name').click();
    await page.keyboard.press(' ');
    await expect(page.locator('#wizard-file-name')).toHaveText(name);
    // Firefox shows the part of a cut-off JPEG that arrived and fills the
    // rest with grey, so the file decodes and gets scored there.
    if (name === 'c_cut.jpg' && browserName === 'firefox') {
      await expect(container).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
      continue;
    }
    await expect(container).toHaveAttribute('data-analysis-status', 'unavailable', { timeout: 20_000 });
    await expect(page.locator('#analysis-score')).toHaveText('No similarity score: the browser could not decode this image. The file may be damaged.');
    await expect(page.locator('#size-compressed')).toHaveText('Could not decode');
    await expect(page.locator('#accept-compressed-btn')).toBeDisabled();
    await expect(page.locator('#accept-original-btn')).toBeEnabled();
  }
});
