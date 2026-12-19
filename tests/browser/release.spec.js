// V08 release gate checks that do not fit an earlier ticket's spec.
import { test, expect } from '@playwright/test';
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
