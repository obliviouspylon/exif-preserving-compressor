// M02 and M03: the embedded metadata panel in the compressor, its per-field
// changes written into the compressed photo, and the "Inspect embedded
// metadata" action in the Immich details drawer. Server mode with
// ExifTool only: the photo server on 4176 uses the ExifTool in .cache/tools
// when it was downloaded (playwright.config.js), and the tests skip without
// it. Read only: the mock Immich server records any write.
import { test, expect } from '../helpers/tagged-user-agent.js';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fixturePath, imageDifference, skipCompressTestsWithoutWorkerCanvas, openSummaryDetails } from '../helpers/browser.js';
import { readZip } from '../helpers/zip.js';
import { mpfImages } from '../helpers/ultra-hdr.js';

const MOCK = 'http://127.0.0.1:4174';
const SERVER = 'http://127.0.0.1:4176/';
const STATIC = 'http://127.0.0.1:4173/';
const BARE = 'http://127.0.0.1:4178/';

const row = (scope, field) => scope.locator(`.metadata-table tr[data-field="${field}"]`);
const cells = (scope, field) => row(scope, field).locator('td');

test.beforeEach(async ({ page, request }, testInfo) => {
  // JPEG candidates need a canvas in workers, which some WebKit builds lack.
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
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

test('server mode: a scan compares the selected originals, marks mismatches and fills the Scanned view', async ({ page, request }) => {
  await openLibrary(page);
  const scan = page.getByRole('button', { name: 'Scan metadata' });
  const mismatches = page.locator('.gallery-badge', { hasText: 'Metadata mismatch' });
  await expect(scan).toBeDisabled();
  for (const name of ['scene.jpg', 'alpha_scene.png']) await page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check();
  await expect(mismatches).toHaveCount(0);
  await scan.click();
  const box = page.getByRole('region', { name: 'Metadata scan' });
  await expect(box.locator('#gallery-scan-status')).toHaveText(/^Scan finished\. 2 of 2 compared: 2 with a mismatch/, { timeout: 20_000 });
  await expect(mismatches).toHaveCount(2);
  await expect(page.locator('.gallery-card', { hasText: 'scene.jpg' }).locator('.gallery-badge[title*="Description"]')).toHaveCount(1);

  await box.getByRole('button', { name: 'Show scanned photos' }).click();
  await expect(page.getByRole('button', { name: 'Scanned (2)' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.gallery-card')).toHaveCount(2);
  const { default: AxeBuilder } = await import('@axe-core/playwright');
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(violations.map(v => `${v.id}: ${v.nodes.map(n => `${n.target} ${n.any.map(a => a.message)}`).join('; ')}`)).toEqual([]);

  await page.locator('#gallery-metadata-filter').selectOption('match');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.locator('.gallery-empty')).toHaveText('No scanned photo matches the filters.');
  await page.locator('#gallery-metadata-filter').selectOption('none');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Select scene.jpg', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select png_icc.png', exact: true })).toHaveCount(1);
  expect(await writes(request)).toEqual([]);

  // Disconnecting forgets the comparisons.
  await page.click('#gallery-disconnect-btn');
  await expect(page.locator('#gallery-view-scanned')).toHaveText('Scanned (0)');
});

test('server mode: a photo opened in the compressor from Immich shows both columns', async ({ page, request }) => {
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
  // Two views, a write and two scans: more than the default 30 s under a full run.
  test.setTimeout(60_000);
  const { default: AxeBuilder } = await import('@axe-core/playwright');
  const scan = async label => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze())
    .violations.map(v => `${label}: ${v.id} ${v.help} ${v.nodes.slice(0, 3).map(n => n.target.join(' ')).join(', ')}`);
  const problems = [];
  await openLibrary(page);
  await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
  await page.locator('#gallery-details').getByRole('button', { name: 'Inspect embedded metadata' }).click();
  await expect(page.locator('#gallery-details .metadata-table')).toBeVisible();
  problems.push(...await scan('drawer'));
  // A PNG: its candidate needs no canvas, so this runs in every browser.
  await openInCompressor(page, SERVER, fixturePath('phase0', 'png_icc.png'));
  await page.locator('#metadata-panel summary').click();
  await page.locator('#metadata-panel .metadata-raw summary').click();
  await expect(page.locator('#metadata-panel .metadata-table')).toBeVisible();
  const panel = page.locator('#metadata-panel');
  await change(panel, 'Capture date and time', '2019-06-12T14:30:00');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(panel.locator('.metadata-write-status.is-ok')).toBeVisible({ timeout: 30_000 });
  await panel.getByLabel('Latitude and longitude', { exact: true }).selectOption('manual');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(panel.locator('#metadata-error-gps')).toBeVisible();
  problems.push(...await scan('compressor panel'));
  expect(problems, problems.join('\n')).toEqual([]);
});

// --- M03: changes written into the compressed photo ---------------------------

async function readDownload(page, selector) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return Buffer.concat(await (await download.createReadStream()).toArray());
}

// The tags of a downloaded photo, read by the photo server's ExifTool.
async function tagsOf(request, bytes) {
  const res = await request.post(`${SERVER}api/metadata/read`, { headers: { 'content-type': 'application/octet-stream' }, data: bytes });
  expect(res.ok()).toBe(true);
  return (await res.json()).tags;
}

async function change(panel, field, value) {
  await panel.getByLabel(field, { exact: true }).selectOption(value === null ? 'clear' : value === 'immich' ? 'immich' : 'manual');
  if (value !== null && value !== 'immich') {
    const input = panel.getByLabel(`${field}, new value`);
    if (await input.evaluate(n => n.tagName) === 'SELECT') await input.selectOption(value);
    else await input.fill(value);
  }
}

const scoreReady = page => expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });

test('server mode: changes go into the compressed photo, are checked, and reach the ZIP; a new change needs a new approval @compress', async ({ page, request }) => {
  test.setTimeout(60_000); // Firefox needs about 30 s when other tests run beside it.
  await openInCompressor(page, SERVER, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
  const panel = page.locator('#metadata-panel');
  if (!(await panel.getAttribute('open') !== null)) await panel.locator('summary').click();
  await change(panel, 'Capture date and time', '2019-06-12T14:30:05');
  await change(panel, 'Latitude and longitude', '-33.9, 151.2');
  await change(panel, 'UTC offset', '+10:00');
  await change(panel, 'Description', 'Harbour, café');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  const status = panel.locator('.metadata-write-status');
  await expect(status).toHaveClass(/is-ok/, { timeout: 30_000 });
  await expect(status.locator('dd')).toHaveText(['2019-06-12 14:30:05', '+10:00', '-33.90000, 151.20000', 'Harbour, café']);
  await expect(status).toContainText('Image data unchanged');
  await expect(page.locator('#metadata-panel-badge')).toHaveText('4 changes');

  await scoreReady(page);
  await expect(page.locator('#accept-compressed-title')).toHaveText('Compressed + Metadata Changes');
  // The longer names stay inside their buttons.
  expect(await page.$$eval('.decision-btn', bs => bs.filter(b => b.scrollWidth > b.clientWidth).map(b => b.id))).toEqual([]);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
  // Changing the plan changes the bytes, so the approval goes.
  await change(panel, 'UTC offset', '+11:00');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
  await expect(status.locator('dd')).toHaveText(['2019-06-12 14:30:05', '+11:00', '-33.90000, 151.20000', 'Harbour, café'], { timeout: 30_000 });
  await scoreReady(page);
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');

  const [entry] = readZip(await readDownload(page, '#download-zip-btn'));
  const tags = await tagsOf(request, entry.data);
  expect(tags['ExifIFD:DateTimeOriginal']).toBe('2019:06:12 14:30:05');
  expect([tags['GPS:GPSLatitude'], tags['GPS:GPSLatitudeRef'], tags['GPS:GPSLongitude'], tags['GPS:GPSLongitudeRef']]).toEqual([33.9, 'S', 151.2, 'E']);
  expect(tags['ExifIFD:OffsetTimeOriginal']).toBe('+11:00');
  expect(tags['IFD0:ImageDescription']).toBe('Harbour, café');
  expect(tags['IFD0:Make']).toBe('FixtureCam');
});

test('server mode: a kept original stays byte for byte, and bad values are refused before anything is written @compress', async ({ page }) => {
  const path = fixturePath('phase0', 'jpeg_srgb_icc.jpg');
  await openInCompressor(page, SERVER, path);
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await change(panel, 'Latitude and longitude', '95, 10');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  const input = panel.getByLabel('Latitude and longitude, new value');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeFocused();
  await expect(panel.locator('#metadata-error-gps')).toHaveText('Latitude runs from -90 to 90 and longitude from -180 to 180.');
  await expect(page.locator('#metadata-panel-badge')).toBeHidden();

  await input.fill('10, 10');
  await change(panel, 'UTC offset', '-03:00');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/, { timeout: 30_000 });
  await page.click('#accept-original-btn');
  await page.click('#complete-wizard-btn');
  const [entry] = readZip(await readDownload(page, '#download-zip-btn'));
  expect(entry.data.equals(readFileSync(path))).toBe(true);
});

// M05: the optimizer's trials carry the metadata changes.
test('server mode: the optimizer writes the changes once, and its recommendation equals a direct write @compress', async ({ page, request }) => {
  test.setTimeout(150_000); // An optimization and three checked writes: about 60 s beside other tests.
  const writes = [];
  page.on('request', r => { if (r.url().endsWith('/api/metadata/write')) writes.push(r); });
  // An Ultra HDR photo with a trailer: the index has to follow the new header.
  const { ultraHdr, gainMapJpeg } = await import('../helpers/ultra-hdr.js');
  const scene = readFileSync(new URL('../../static/samples/mesh-gradient-2000x1225.jpg', import.meta.url));
  const gain = gainMapJpeg(readFileSync(fixturePath('viewer', 'p3_scene.jpg')));
  const buffer = ultraHdr(scene, gain, { trailer: Buffer.from('SEFH some phone data SEFT'), padding: false });
  await openInCompressor(page, SERVER, { name: 'hdr.jpg', mimeType: 'image/jpeg', buffer });
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await change(panel, 'Capture date and time', '2024-01-02T03:04:05');
  await change(panel, 'Latitude and longitude', '10, 20');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/, { timeout: 30_000 });
  await expect(page.locator('#accept-metadata-btn')).toBeEnabled({ timeout: 30_000 });
  // The original with changes: ExifTool leaves the main image's size behind.
  const only = Buffer.from(await page.evaluate(async () => {
    const { state } = await import('./js/state.js');
    return [...new Uint8Array(await state.files[0].metadataOnly.blob.arrayBuffer())];
  }));
  expect(mpfImages(only)[0].size).toBe(mpfImages(only)[1].start);
  await scoreReady(page);
  const before = writes.length;

  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-status')).toHaveAttribute('data-status', 'recommended', { timeout: 60_000 });
  expect(writes.length - before).toBe(1);
  await expect(page.locator('#optimizer-candidates-body tr').nth(1)).toBeAttached();
  await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/);
  await expect(panel.locator('.metadata-readback dd')).toHaveText(['2024-01-02 03:04:05', '10.00000, 20.00000']);
  await scoreReady(page);

  // The same quality encoded and written directly gives the same bytes.
  const same = await page.evaluate(async () => {
    const { state } = await import('./js/state.js');
    const { getOrCompressItem } = await import('./js/wizard.js');
    const f = state.files[0];
    const best = f.optimizer.result.best.blob;
    const direct = await getOrCompressItem({ ...f, compressedBlob: null, compressionPromise: null, activeWorkerTaskId: null });
    const [a, b] = await Promise.all([best, direct].map(async x => new Uint8Array(await x.arrayBuffer())));
    return { loaded: f.compressedBlob === best, equal: a.length === b.length && a.every((v, i) => v === b[i]), checked: !!best.metadata };
  });
  expect(same).toEqual({ loaded: true, equal: true, checked: true });

  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  const [entry] = readZip(await readDownload(page, '#download-zip-btn'));
  const tags = await tagsOf(request, entry.data);
  expect(tags['ExifIFD:DateTimeOriginal']).toBe('2024:01:02 03:04:05');
  const [main, map] = mpfImages(Buffer.from(entry.data));
  expect(main.size).toBe(map.start);
  expect(Buffer.from(entry.data).subarray(map.start, map.start + map.size).equals(gain)).toBe(true);
});

test('server mode: new metadata changes drop the optimizer\'s recommendation @compress', async ({ page }) => {
  test.setTimeout(60_000);
  await openInCompressor(page, SERVER, fixturePath('phase0', 'jpeg_srgb_icc.jpg'));
  await scoreReady(page);
  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-status')).not.toHaveAttribute('data-status', /none|optimizing/, { timeout: 40_000 });
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await change(panel, 'Description', 'New text');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(page.locator('#optimizer-status')).toHaveAttribute('data-status', 'none');
  await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/, { timeout: 30_000 });
});

// M04: the original picture with only the metadata changed.
for (const [name, compressTag, field, value, tag, expected] of [
  ['jpeg_srgb_icc.jpg', ' @compress', 'Latitude and longitude', '10, 20', 'GPS:GPSLatitude', 10],
  ['png_icc.png', '', 'Capture date and time', '2024-01-02T03:04:05', 'XMP-exif:DateTimeOriginal', '2024:01:02 03:04:05'],
]) {
  test(`server mode: metadata-only keeps the picture of ${name} and writes the change${compressTag}`, async ({ page, request }) => {
    test.setTimeout(60_000);
    const path = fixturePath('phase0', name);
    const original = readFileSync(path);
    await openInCompressor(page, SERVER, path);
    const button = page.getByRole('button', { name: 'Original + Metadata Changes' });
    await expect(button).toBeHidden();
    const panel = page.locator('#metadata-panel');
    if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
    await change(panel, field, value);
    await panel.getByRole('button', { name: 'Apply changes' }).click();
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await expect(button).toContainText(/larger|smaller|same size/);
    await expect(panel.locator('.metadata-only-status')).toContainText('picture data unchanged');
    await button.click();
    await expect(button).toHaveClass(/selected/);

    // Another change makes other bytes, so the choice goes back to pending.
    await change(panel, 'Description', 'Second version');
    await panel.getByRole('button', { name: 'Apply changes' }).click();
    await expect(button).not.toHaveClass(/selected/);
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click();
    await page.click('#complete-wizard-btn');
    await expect(page.locator('#stats-cnt-meta')).toHaveText('1');
    await expect(page.locator('.tbl-badge')).toHaveText('Original + Metadata Changes');

    const [entry] = readZip(await readDownload(page, '#download-zip-btn'));
    const read = async data => (await request.post(`${SERVER}api/metadata/read`, { data, headers: { 'Content-Type': 'application/octet-stream' } })).json();
    const [before, after] = [await read(original), await read(entry.data)];
    expect(after.imageDataSha256).toBe(before.imageDataSha256);
    expect(after.tags[tag]).toBe(expected);
    expect(after.tags['XMP-dc:Description'] ?? after.tags['IFD0:ImageDescription']).toBe('Second version');
    expect(await imageDifference(page, original, entry.data)).toBe(0);
    await openSummaryDetails(page);
    const csv = (await readDownload(page, '#download-report-btn')).toString('utf8').trim().split('\r\n');
    expect(csv[1]).toContain('accepted_metadata');
    // The last column, the JPEG encoder, is empty: nothing was encoded.
    expect(csv[1].endsWith(field.startsWith('Lat') ? ',gps description,' : ',date description,')).toBe(true);
  });
}

test('server mode: a plan this format cannot hold fails with the reason, and discarding it brings the candidate back', async ({ page }) => {
  await openInCompressor(page, SERVER, fixturePath('phase0', 'png_icc.png'));
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await change(panel, 'UTC offset', '+01:00');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  const status = panel.locator('.metadata-write-status');
  await expect(status).toHaveClass(/is-failed/, { timeout: 30_000 });
  await expect(status).toContainText('A PNG keeps its UTC offset in the XMP capture date');
  await expect(page.locator('#size-compressed')).toHaveText('Metadata not written');
  await panel.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.locator('#metadata-panel-badge')).toBeHidden();
  await expect(status).toBeHidden();
  await expect(page.locator('#size-compressed')).not.toHaveText(/Metadata not written|Sizing/, { timeout: 30_000 });
});

test('server mode: Immich\'s values can be written into a photo opened from Immich, without writing to Immich @compress', async ({ page, request }) => {
  await openLibrary(page);
  await page.getByRole('checkbox', { name: 'Select scene.jpg', exact: true }).check();
  await page.getByRole('button', { name: 'Open in compressor' }).click();
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await expect(panel.getByLabel('UTC offset', { exact: true }).locator('option[value="immich"]')).toHaveText('Use Immich\'s value: +01:00 (Europe/Lisbon)');
  // Only date, time, location and description can be changed.
  await expect(panel.locator('.metadata-choice')).toHaveCount(4);
  for (const field of ['Capture date and time', 'UTC offset', 'Latitude and longitude', 'Description']) await change(panel, field, 'immich');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  const status = panel.locator('.metadata-write-status');
  await expect(status).toHaveClass(/is-ok/, { timeout: 30_000 });
  await expect(status.locator('dt')).toHaveText(['Capture date and time', 'UTC offset', 'Latitude and longitude', 'Description']);
  await expect(status.locator('dd')).toHaveText(['2024-05-18 12:00:00', '+01:00', '38.70000, -9.14000', 'Harbour at dusk']);
  expect(await writes(request)).toEqual([]);
});

// The owner's own phone photo, kept out of the repository. Put a copy at
// .cache/local-fixtures/phone.jpg to run this.
const PHONE = fileURLToPath(new URL('../../.cache/local-fixtures/phone.jpg', import.meta.url));

test('server mode: a real phone photo keeps its camera and maker tags through compression and a date and location write @compress', async ({ page, request }) => {
  test.skip(!existsSync(PHONE), 'No local phone photo in .cache/local-fixtures');
  test.setTimeout(120_000);
  await openInCompressor(page, SERVER, PHONE);
  const panel = page.locator('#metadata-panel');
  if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
  await change(panel, 'Capture date and time', '2026-12-21T19:00:00');
  await change(panel, 'Latitude and longitude', '43.6426, -79.3871');
  await change(panel, 'Description', 'Écrit à la main');
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/, { timeout: 60_000 });
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 90_000 });
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  const [entry] = readZip(await readDownload(page, '#download-zip-btn'));
  const before = await tagsOf(request, readFileSync(PHONE));
  const after = await tagsOf(request, entry.data);
  expect(after['ExifIFD:DateTimeOriginal']).toBe('2026:12:21 19:00:00');
  expect([after['GPS:GPSLatitude'], after['GPS:GPSLongitudeRef']]).toEqual([43.6426, 'W']);
  // Everything apart from the date, location, description, the size of the
  // main image and where embedded data starts is unchanged, including the
  // Ultra HDR gain map and the Samsung trailer.
  const expected = /^(ExifIFD:(DateTimeOriginal|SubSecTimeOriginal)|IFD0:ImageDescription|GPS:|Composite:|File:(FileSize|CurrentIPTCDigest|ExifByteOrder)|XMP-x:XMPToolkit|IFD1:ThumbnailOffset|MPImage\d+:MPImageStart|MPImage1:MPImageLength)/;
  const differ = Object.keys({ ...before, ...after }).filter(k => !expected.test(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  expect(differ).toEqual([]);
  const tailOf = buf => buf.subarray(mpfImages(buf)[1].start);
  expect(tailOf(Buffer.from(entry.data)).equals(tailOf(readFileSync(PHONE)))).toBe(true);
  for (const k of ['IFD0:Make', 'IFD0:Model', 'ExifIFD:ISO', 'ExifIFD:FNumber', 'ExifIFD:ExposureTime', 'ICC_Profile:ProfileDescription', 'Google:GainMapImage', 'Samsung:TimeStamp', 'Samsung:MCCData']) expect(after[k], k).toEqual(before[k]);
});
