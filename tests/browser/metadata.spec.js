// M02: the embedded metadata panel in the compressor and the "Inspect
// embedded metadata" action in the Immich details drawer. Server mode with
// ExifTool only: the photo server on 4176 uses the ExifTool in .cache/tools
// when it was downloaded (playwright.config.js), and the tests skip without
// it. Read only: the mock Immich server records any write.
import { test, expect } from '../helpers/tagged-user-agent.js';
import { fixturePath } from '../helpers/browser.js';

const MOCK = 'http://127.0.0.1:4174';
const SERVER = 'http://127.0.0.1:4176/';
const STATIC = 'http://127.0.0.1:4173/';
const BARE = 'http://127.0.0.1:4178/';

const row = (scope, field) => scope.locator(`.metadata-table tr[data-field="${field}"]`);
const cells = (scope, field) => row(scope, field).locator('td');

test.beforeEach(async ({ request }, testInfo) => {
  if (!testInfo.title.startsWith('server mode')) return;
  const status = await (await request.get(`${SERVER}api/status`)).json();
  test.skip(!status.exiftool.available, `No ExifTool for this server: ${status.exiftool.message}`);
});

async function openInCompressor(page, url, path) {
  await page.goto(url);
  await page.setInputFiles('#files-input', path);
  await expect(page.locator('#queue-count')).toHaveText('1 Photo');
  await expect(page.locator('#upload-progress-container')).toBeHidden();
  await page.click('#start-wizard-btn');
  await expect(page.locator('#view-wizard')).toBeVisible();
}

test('server mode: a local file\'s metadata is listed on demand, without an Immich column', async ({ page }) => {
  const reads = [];
  page.on('request', r => { if (r.url().endsWith('/api/metadata/read')) reads.push(r.method()); });
  await openInCompressor(page, SERVER, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
  const panel = page.locator('#metadata-panel');
  await expect(panel).toBeVisible();
  expect(reads).toEqual([], 'nothing is read until the section is opened');
  await panel.locator('summary').click();
  await expect(panel.locator('.metadata-table tbody tr[data-field]')).toHaveCount(13);
  await expect(cells(panel, 'camera')).toHaveText('FixtureCam Model 1');
  await expect(cells(panel, 'colour')).toHaveText('sRGB built-in');
  await expect(cells(panel, 'dimensions')).toHaveText('64 × 48');
  await expect(cells(panel, 'date')).toHaveText('Not in the file');
  await expect(panel.locator('thead th')).toHaveText(['Field', 'In the file']);
  await expect(panel.locator('.metadata-hash')).toHaveText(/^Image data SHA-256: [0-9a-f]{64}$/);
  await panel.locator('.metadata-raw summary').click();
  await expect(panel.locator('.metadata-raw-list dt', { hasText: 'IFD0:Make' })).toBeVisible();
  expect(reads).toEqual(['POST']);
  // The section stays open for the next visit, and one read per photo.
  await page.reload();
  await openInCompressor(page, SERVER, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
  await expect(panel).toHaveAttribute('open', '');
  await expect(cells(panel, 'camera')).toHaveText('FixtureCam Model 1');
});

test('browser-only mode and a server without ExifTool show no metadata section', async ({ page }) => {
  for (const url of [STATIC, BARE]) {
    await openInCompressor(page, url, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
    await expect(page.locator('#metadata-panel')).toBeHidden();
  }
});

async function openLibrary(page) {
  await page.goto(SERVER);
  await page.getByRole('tab', { name: 'Immich library' }).click();
  await page.locator('#immich-api-key').fill('test-read-key');
  await page.getByRole('button', { name: 'Test and connect' }).click();
  await page.getByRole('button', { name: 'Open library' }).click();
  await expect(page.locator('#gallery-status')).toContainText('loaded');
}

// The mock records every write route it was asked for. No test writes, so
// the list stays empty.
async function writes(request) {
  return (await (await request.get(`${MOCK}/__mock/log`)).json()).writes;
}

test('server mode: the details drawer compares the original with Immich, field by field', async ({ page, request }) => {
  await openLibrary(page);
  await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
  const drawer = page.locator('#gallery-details');
  await drawer.getByRole('button', { name: 'Inspect embedded metadata' }).click();
  await expect(drawer.locator('.metadata-table tbody tr[data-field]')).toHaveCount(13);
  await expect(drawer.getByRole('button', { name: 'Inspect embedded metadata' })).toBeHidden();
  // The mock's scene.jpg holds a camera and its size, and no date, place or
  // description; the mock's asset record has all of them.
  await expect(row(drawer, 'dimensions')).toHaveAttribute('data-status', 'match');
  await expect(row(drawer, 'camera')).toHaveAttribute('data-status', 'conflict');
  await expect(cells(drawer, 'camera')).toHaveText(['FixtureCam Model 1', 'Canon EOS R6', 'Conflict']);
  // The drawer is narrow, so each field is stacked with its column names.
  // Browsers write the computed content differently, so only the label is checked.
  expect(await cells(drawer, 'camera').first().evaluate(td => getComputedStyle(td, '::before').content)).toContain('In the file');
  for (const field of ['date', 'gps', 'description', 'rating']) await expect(row(drawer, field)).toHaveAttribute('data-status', 'missing-file');
  await expect(row(drawer, 'colour')).toHaveAttribute('data-status', 'unknown');
  await expect(drawer.locator('.metadata-note-row').first()).toContainText('may have taken this one from the file\'s timestamps');
  expect(await writes(request)).toEqual([]);
});

test('server mode: a photo opened in the compressor from Immich shows both columns @compress', async ({ page, request }) => {
  await openLibrary(page);
  await page.getByRole('checkbox', { name: 'Select scene.jpg', exact: true }).check();
  await page.getByRole('button', { name: 'Open in compressor' }).click();
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  const panel = page.locator('#metadata-panel');
  await panel.locator('summary').click();
  await expect(panel.locator('thead th')).toHaveText(['Field', 'In the file', 'In Immich', 'Status']);
  await expect(row(panel, 'description')).toHaveAttribute('data-status', 'missing-file');
  await expect(row(panel, 'description').locator('td').nth(1)).toContainText('Harbour at dusk');
  expect(await writes(request)).toEqual([]);
});

test('server mode: axe finds no WCAG A or AA problems in the metadata views', async ({ page }) => {
  const { default: AxeBuilder } = await import('@axe-core/playwright');
  const scan = async label => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze())
    .violations.map(v => `${label}: ${v.id} ${v.help} ${v.nodes.slice(0, 3).map(n => n.target.join(' ')).join(', ')}`);
  const problems = [];
  await openLibrary(page);
  await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
  await page.locator('#gallery-details').getByRole('button', { name: 'Inspect embedded metadata' }).click();
  await expect(page.locator('#gallery-details .metadata-table')).toBeVisible();
  problems.push(...await scan('drawer'));
  await openInCompressor(page, SERVER, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
  await page.locator('#metadata-panel summary').click();
  await page.locator('#metadata-panel .metadata-raw summary').click();
  await expect(page.locator('#metadata-panel .metadata-table')).toBeVisible();
  problems.push(...await scan('compressor panel'));
  expect(problems, problems.join('\n')).toEqual([]);
});
