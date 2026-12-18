// Sample image and the reason for SSIMULACRA 2: the gradient sample at low
// quality bands visibly. Luma SSIM still rates it highly; SSIMULACRA 2 does not.
import { test, expect } from '@playwright/test';
import { skipCompressTestsWithoutWorkerCanvas } from '../helpers/browser.js';

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const container = page => page.locator('#comparison-container');

test('Try a sample image adds the gradient to the queue @compress', async ({ page }) => {
  await page.goto('/');
  await page.click('#sample-btn');
  await expect(page.locator('#queue-list')).toContainText('mesh-gradient-2000x1225.jpg');
  await expect(page.locator('#start-wizard-btn')).toBeEnabled();
});

test('Banded gradient: SSIMULACRA 2 is low where SSIM stays high @compress', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await page.click('#sample-btn');
  await expect(page.locator('#start-wizard-btn')).toBeEnabled();
  await page.click('#start-wizard-btn');
  const state = async () => `${await container(page).getAttribute('data-analysis-status')}/${await container(page).getAttribute('data-analysis-stale')}`;
  // Score the default quality first, so the change below makes a new candidate.
  await expect.poll(state, { timeout: 60_000 }).toBe('ready/false');
  const firstKey = await container(page).getAttribute('data-analysis-key');
  await page.locator('#wizard-quality-slider').fill('10');
  await expect(container(page)).not.toHaveAttribute('data-analysis-key', firstKey, { timeout: 30_000 });
  await expect.poll(state, { timeout: 60_000 }).toBe('ready/false');
  await expect(page.locator('#analysis-scope')).toHaveText('Full resolution');
  const text = await page.locator('#analysis-score').textContent();
  // Firefox adds a colour-profile warning after the scores: the sample has an ICC profile.
  const m = text.match(/^SSIMULACRA 2 (\d+\.\d)\/100 ([a-z ]+) · SSIM (0\.\d{4})/);
  expect(m, text).not.toBeNull();
  expect(Number(m[1])).toBeLessThan(50);
  expect(Number(m[3])).toBeGreaterThan(0.9);
});
