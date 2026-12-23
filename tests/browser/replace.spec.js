// A07 and A08: photos prepared for replacement, in real browsers with real
// IndexedDB. Nothing here may change Immich, so every test ends by checking
// that the mock saw no write.
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '../helpers/tagged-user-agent.js';
import { skipCompressTestsWithoutWorkerCanvas } from '../helpers/browser.js';

const MOCK = 'http://127.0.0.1:4174';
const APP = 'http://127.0.0.1:4176/';

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});
test.afterEach(async ({ request }) => {
  const log = await (await request.get(`${MOCK}/__mock/log`)).json();
  expect(log.writes).toEqual([]);
});

async function openLibrary(page) {
  await page.goto(APP);
  await page.getByRole('tab', { name: 'Immich library' }).click();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeEnabled();
  await page.locator('#immich-api-key').fill('test-read-key');
  await page.getByRole('button', { name: 'Test and connect' }).click();
  await page.getByRole('button', { name: 'Open library' }).click();
  await expect(page.locator('#gallery-status')).toContainText('loaded');
}

async function importPhotos(page, names) {
  for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check();
  await page.getByRole('button', { name: 'Open in compressor' }).click();
  await expect(page.locator('#view-wizard')).toBeVisible();
}

// Approves the compressed file of the photo on screen.
async function approve(page) {
  const button = page.locator('#accept-compressed-btn');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 60_000 });
  await expect(button).toBeEnabled({ timeout: 60_000 });
  await button.click();
}

async function toSummary(page) {
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toBeVisible();
}

async function prepareScene(page) {
  await openLibrary(page);
  await importPhotos(page, ['scene.jpg']);
  await approve(page);
  await toSummary(page);
  await page.getByRole('button', { name: 'Prepare for Immich' }).click();
  await expect(page.locator('#replace-status')).toContainText('1 photo prepared. Nothing was changed in Immich.', { timeout: 30_000 });
}

test('an approved photo is checked, stored and still there after a reload @compress', async ({ page }) => {
  test.setTimeout(120_000);
  await prepareScene(page);
  const row = page.locator('#replace-rows tr');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('scene.jpg');
  await expect(row).toContainText('Compressed, score');
  await expect(row).toContainText('date, location, description, rating, favorite, 1 album, 1 tag');
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(scan.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(' ')}`)).toEqual([]);

  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'no sideways scroll on a phone').toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 800 });

  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download new files (ZIP)' }).click();
  const zip = readFileSync(await (await downloading).path());
  expect(zip.subarray(0, 2).toString()).toBe('PK');
  expect(zip.includes('scene.jpg')).toBe(true);

  // The key is nowhere in the database.
  const text = await page.evaluate(async () => {
    const { stageStore } = await import('./js/immich/stage-store.js');
    const { immich } = await import('./js/immich/client.js');
    const { scopeOf } = await import('./js/immich/replace-plan.js');
    const jobs = await stageStore.jobs(scopeOf(immich.state()));
    const other = await stageStore.jobs({ server: jobs[0].server, accountId: 'someone-else' });
    return JSON.stringify({ jobs, other: other.length });
  });
  expect(text).not.toContain('test-read-key');
  expect(JSON.parse(text).other, 'another account sees nothing').toBe(0);

  await openLibrary(page);
  await page.getByRole('button', { name: 'Prepared photos (1)' }).click();
  await expect(row).toContainText('scene.jpg');
  await page.getByRole('button', { name: 'Remove scene.jpg' }).click();
  await expect(page.locator('#replace-status')).toContainText('1 photo removed');
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Back' }).last().click();
  await expect(page.locator('#gallery-prepared-btn')).toBeHidden();
});

test('changing the decision drops the prepared file, and a blocked photo says why @compress', async ({ page }) => {
  test.setTimeout(150_000);
  await openLibrary(page);
  await importPhotos(page, ['scene.jpg', 'orient_6.jpg']);
  await approve(page);
  await expect(page.locator('#wizard-step-index')).toContainText('2 of 2');
  await approve(page);
  await toSummary(page);
  await page.getByRole('button', { name: 'Prepare for Immich' }).click();
  await expect(page.locator('#replace-status')).toContainText('1 photo prepared, 1 blocked', { timeout: 30_000 });
  await expect(page.locator('#replace-blocked-rows li')).toHaveText('orient_6.jpg: The new file is not smaller than the original.');
  await expect(page.locator('#replace-rows tr')).toContainText('scene.jpg');

  await page.locator('#replace-back-btn').click();
  await page.locator('#summary-table-body tr', { hasText: 'scene.jpg' }).getByRole('button', { name: 'Modify' }).click();
  await page.click('#accept-original-btn');
  await toSummary(page);
  await page.getByRole('button', { name: 'Prepare for Immich' }).click();
  await expect(page.locator('#replace-status')).toContainText('0 photos prepared, 1 blocked', { timeout: 30_000 });
  await expect(page.locator('#replace-list')).toBeHidden();
  await expect(page.locator('#replace-totals')).toContainText('Kept as they are1 photo');
});

test('disconnecting closes the page and hides the list @compress', async ({ page }) => {
  test.setTimeout(120_000);
  await prepareScene(page);
  await page.evaluate(async () => (await import('./js/immich/client.js')).immich.disconnect());
  await expect(page.locator('#view-summary')).toBeVisible();
  await expect(page.locator('#replace-open-btn')).toBeHidden();
  await expect(page.locator('#replace-rows tr')).toHaveCount(0);
});
