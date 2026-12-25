// A07 to A11: photos prepared for replacement, uploaded and trashed, in real browsers
// with real IndexedDB. Only the tests under "upload" may change Immich, on a
// mock of their own each. Every test ends by checking that the other saw no write.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '../helpers/tagged-user-agent.js';
import { startMockImmich, defaultLibrary, READ_ONLY_PERMISSIONS } from '../helpers/mock-immich.js';
import { startPhotoServer } from '../helpers/photo-server.js';
import { chunk, makePng, rowsOf } from '../helpers/png-writer.js';
import { databaseText, openSummaryDetails } from '../helpers/browser.js';

// Downloaded by hand into .cache/tools; the Phase 4 test skips without it.
const EXIFTOOL = fileURLToPath(new URL('../../.cache/tools/exiftool/Image-ExifTool-13.70', import.meta.url));
const MOCK = 'http://127.0.0.1:4174';
const APP = 'http://127.0.0.1:4176/';

test.afterEach(async ({ request }) => {
  const log = await (await request.get(`${MOCK}/__mock/log`)).json();
  expect(log.writes).toEqual([]);
});

async function openLibrary(page, { app = APP, replace = false, key = replace ? 'test-write-key' : 'test-read-key' } = {}) {
  await page.goto(app);
  await page.getByRole('tab', { name: 'Replace photos' }).click();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeEnabled();
  if (!replace) await page.getByRole('radio', { name: 'Read only and export' }).check();
  await page.locator('#immich-api-key').fill(key);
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
  await openSummaryDetails(page);
}

// The page with the separate steps, by way of the list of replaced photos.
async function openDetailsPage(page) {
  await page.getByRole('button', { name: /^Replaced photos/ }).click();
  await page.getByRole('button', { name: 'Replacement details' }).click();
}

async function prepareScene(page, connection) {
  await openLibrary(page, connection);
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

  // The database holds the record and both files, and nowhere the key.
  const database = await databaseText(page);
  expect(database).toContain('Harbour at dusk');
  expect(database).toContain(':original');
  expect(database).not.toContain('test-read-key');

  const others = await page.evaluate(async () => {
    const { stageStore } = await import('./js/immich/stage-store.js');
    const { immich } = await import('./js/immich/client.js');
    const { scopeOf } = await import('./js/immich/replace-plan.js');
    const jobs = await stageStore.jobs(scopeOf(immich.state()));
    const other = await stageStore.jobs({ server: jobs[0].server, accountId: 'someone-else' });
    return other.length;
  });
  expect(others, 'another account sees nothing').toBe(0);

  await openLibrary(page);
  await openDetailsPage(page);
  await expect(row).toContainText('scene.jpg');
  await page.getByRole('button', { name: 'Remove scene.jpg' }).click();
  await expect(page.locator('#replace-status')).toContainText('1 photo removed');
  await expect(row).toHaveCount(0);
  await page.locator('#replace-back-btn').click();
  await expect(page.locator('#history-empty')).toHaveText('No photos replaced yet.');
  await page.locator('#history-back-btn').click();
  await expect(page.locator('#view-gallery')).toBeVisible();
});

test('changing the decision drops the prepared file, and a blocked photo says why @compress @chromium', async ({ page }) => {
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

test('originals and the journal can be saved, and an import restores the records @compress @chromium', async ({ page, context }) => {
  test.setTimeout(150_000);
  await prepareScene(page);
  const readiness = page.locator('#replace-readiness');
  await expect(readiness).toContainText('Blocked You are connected read only.');
  await expect(readiness).toContainText('Ready Immich keeps originals in the trash for 30 days.');
  await expect(readiness).toContainText('1 of 1 originals have not been downloaded');

  let downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download originals (ZIP)' }).click();
  expect((await downloading).suggestedFilename()).toMatch(/^immich-originals-.*\.zip$/);
  await expect(readiness).toContainText('A ZIP of the originals was handed to the browser');

  downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export journal' }).click();
  const path = await (await downloading).path();
  const text = readFileSync(path, 'utf8');
  expect(text).not.toContain('test-read-key');
  expect(JSON.parse(text).jobs).toHaveLength(1);

  // A second tab that holds the lock keeps this one from preparing.
  const second = await context.newPage();
  await second.goto(APP);
  await second.evaluate(() => new Promise(held => {
    navigator.locks.request('immich-replace-batch', () => { held(); return new Promise(done => { window.release = done; }); });
  }));
  await page.getByRole('button', { name: 'Remove all' }).click();
  await expect(page.locator('#replace-rows tr')).toHaveCount(0);
  await page.locator('#replace-back-btn').click();
  await page.getByRole('button', { name: 'Prepare for Immich' }).click();
  await expect(page.locator('#replace-status')).toContainText('Another tab of this app is preparing');
  await second.evaluate(() => window.release());
  await second.close();

  const file = body => ({ name: 'journal.json', mimeType: 'application/json', buffer: Buffer.from(body) });
  await page.setInputFiles('#replace-journal-file', file(text.replace('"latitude": 38.7', '"latitude": 1')));
  await expect(page.locator('#replace-status')).toContainText('Record 1 of the journal is damaged. Nothing was imported.');
  await page.setInputFiles('#replace-journal-file', file(text));
  await expect(page.locator('#replace-status')).toHaveText('1 record imported.');
  await expect(page.locator('#replace-rows tr')).toContainText('Files missing: prepare it again');
  await expect(page.locator('#replace-export-btn')).toBeDisabled();

  // A record of a started replacement comes back too, and cannot be removed.
  const started = JSON.parse(text);
  const at = new Date().toISOString();
  for (const state of ['APPROVED', 'PREFLIGHT_PASSED', 'UPLOAD_INTENT']) started.jobs[0].events.push({ at, state });
  started.jobs[0].state = 'UPLOAD_INTENT';
  await page.setInputFiles('#replace-journal-file', file(JSON.stringify(started)));
  await expect(page.locator('#replace-started-rows li')).toContainText('scene.jpg: Upload started, outcome not known');
  await expect(readiness).toContainText('1 earlier upload is not finished');
  await expect(page.locator('#replace-remove-all-btn')).toBeDisabled();
  await page.locator('#replace-back-btn').click();
  await page.getByRole('button', { name: 'Prepare for Immich' }).click();
  await expect(page.locator('#replace-blocked-rows li')).toContainText('A replacement of this photo already started.', { timeout: 30_000 });
});

test('the store keeps files byte for byte, and a failed step writes nothing @compress', async ({ page }) => {
  await page.goto(APP);
  const result = await page.evaluate(async () => {
    const { stageStore } = await import('./js/immich/stage-store.js');
    const { recordStep } = await import('./js/immich/journal.js');
    const scope = { server: 's', accountId: 'a' };
    const job = { id: 'one', ...scope, state: 'CANDIDATE_STAGED', createdAt: '1', updatedAt: '1', source: { assetId: 'x' }, events: [] };
    await stageStore.stage(job, { original: new Blob([new Uint8Array([1, 2, 3])]), candidate: new Blob([new Uint8Array([4])]) });
    const bytes = [...new Uint8Array(await (await stageStore.blob('one', 'original')).arrayBuffer())];
    const refused = await recordStep('one', scope, 'TRASH_INTENT').catch(e => e.message);
    const wrong = await recordStep('one', { ...scope, accountId: 'b' }, 'APPROVED').catch(e => e.message);
    await recordStep('one', scope, 'APPROVED');
    const [after] = await stageStore.jobs(scope);
    const removedByOther = await stageStore.remove(['one'], { ...scope, accountId: 'b' });
    const removed = await stageStore.remove(['one'], scope);
    return { bytes, refused, wrong, state: after.state, events: after.events.length, removedByOther, removed, blob: await stageStore.blob('one', 'original') };
  });
  expect(result).toEqual({
    bytes: [1, 2, 3], refused: 'A replacement cannot go from CANDIDATE_STAGED to TRASH_INTENT.', wrong: 'This photo is no longer in the journal.',
    state: 'APPROVED', events: 1, removedByOther: 0, removed: 1, blob: null,
  });
});

test('a read-only connection says why it cannot replace, and the details can stay open @compress @chromium', async ({ page }) => {
  test.setTimeout(120_000);
  await openLibrary(page);
  await importPhotos(page, ['scene.jpg']);
  await approve(page);
  await page.click('#complete-wizard-btn');
  await page.getByRole('button', { name: 'Replace in Immich' }).click();
  await expect(page.locator('#ready-problem')).toHaveText('You are connected read only. Connect again and choose "Replace originals".');
  await expect(page.locator('#run-dialog')).toBeHidden();
  await page.locator('#summary-details > summary').click();
  await page.getByRole('checkbox', { name: 'Always show the details' }).check();
  await page.getByRole('button', { name: 'Change the connection' }).click();
  await expect(page.locator('#immich-connected')).toBeVisible();
  await page.reload();
  await expect(page.locator('#summary-details')).toHaveAttribute('open', '');
});

test('disconnecting closes the page and hides the list @compress @chromium', async ({ page }) => {
  test.setTimeout(120_000);
  await prepareScene(page);
  await page.evaluate(async () => (await import('./js/immich/client.js')).immich.disconnect());
  await expect(page.locator('#view-summary')).toBeVisible();
  await expect(page.locator('#replace-open-btn')).toBeHidden();
  await expect(page.locator('#replace-rows tr')).toHaveCount(0);
});

test.describe('upload', () => {
  let mock;
  let photo;
  let connection;
  test.beforeEach(async () => {
    mock = await startMockImmich({
      uploads: true, extractMs: 300,
      // Without the assets that hold the same file as scene.jpg.
      library: { ...defaultLibrary(), assets: defaultLibrary().assets.filter(a => a.n < 9) },
      keys: {
        'test-write-key': { name: 'Full', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload', 'asset.copy', 'asset.update', 'tag.asset', 'album.update', 'sharedLink.read', 'face.update', 'face.create', 'asset.delete'] },
        'test-upload-key': { name: 'Upload', permissions: [...READ_ONLY_PERMISSIONS, 'asset.upload'] },
      },
    });
    photo = await startPhotoServer(mock.origin);
    connection = { app: `${photo.origin}/`, replace: true };
  });
  test.afterEach(async () => {
    await photo?.close();
    await mock?.close();
  });
  const newAsset = async page => {
    const text = await page.locator('#replace-started-rows li').textContent();
    const id = /New asset ID ([0-9a-f-]{36})/.exec(text)[1];
    return mock.state.assets.find(a => a.dto.id === id).dto;
  };

  test('after a whole replacement the key is nowhere, and names from Immich stay text @compress', async ({ page }) => {
    test.setTimeout(150_000);
    // Text that would become an element if the page ever used it as HTML.
    const evil = part => `<b class="evil" onclick="x">${part}</b>&amp;'`;
    const source = mock.state.assets.find(a => a.dto.originalFileName === 'scene.jpg');
    mock.state.assets.splice(0, mock.state.assets.length, source);
    source.dto.originalFileName = `${evil('name')}.jpg`;
    source.dto.exifInfo.description = evil('description');
    source.dto.exifInfo.make = evil('make');
    for (const t of mock.state.tags) t.name = t.value = evil('tag');
    for (const a of mock.state.albums) a.albumName = evil('album');
    mock.state.owner.name = evil('owner');

    const said = [];
    page.on('console', m => said.push(m.text()));
    page.on('pageerror', e => said.push(e.message));
    const addresses = [];
    page.on('request', r => addresses.push(r.url()));
    const check = async where => {
      expect(await page.locator('.evil').count(), where).toBe(0);
      const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href, document.documentElement.outerHTML, [...document.querySelectorAll('input')].map(i => i.value)]));
      expect(kept, where).not.toContain('test-write-key');
    };

    await openLibrary(page, connection);
    await expect(page.locator('#gallery-grid .gallery-card-name')).toHaveText([source.dto.originalFileName]);
    await check('library');
    await page.locator('#gallery-grid').getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Open in compressor' }).click();
    await expect(page.locator('#wizard-file-name')).toHaveText(source.dto.originalFileName);
    await approve(page);
    await check('compressor');
    await page.click('#complete-wizard-btn');
    await openSummaryDetails(page);
    await check('summary');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    const dialog = page.locator('#run-dialog');
    await expect(dialog).toBeVisible();
    await check('dialog');
    await dialog.getByRole('button', { name: /^Replace/ }).click();
    await expect.poll(() => source.dto.isTrashed, { timeout: 60_000 }).toBe(true);
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 30_000 });
    await expect(page.locator('#history-title')).toHaveText('Replaced photos (1)');
    await check('replaced photos');
    await page.getByRole('button', { name: 'Choose more photos' }).click();
    await openDetailsPage(page);
    await check('replacement details');
    expect(await databaseText(page)).not.toContain('test-write-key');
    expect(said.join('\n')).not.toContain('test-write-key');
    expect(addresses.join('\n')).not.toContain('test-write-key');
  });

  test('a confirmed photo is uploaded, gets its Immich values and is kept in the journal @compress', async ({ page }) => {
    test.setTimeout(150_000);
    await prepareScene(page, connection);
    await expect(page.locator('#replace-readiness')).toContainText('Ready The API key can upload photos and copy their Immich values.');
    await page.getByRole('button', { name: 'Upload to Immich…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Upload to Immich' });
    await expect(dialog).toContainText('1 photo,');
    await expect(dialog).toContainText('owner@example.test');
    const scan = await new AxeBuilder({ page }).include('#upload-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(scan.violations.map(v => v.id)).toEqual([]);
    const start = dialog.getByRole('button', { name: 'Upload 1 photo' });
    await expect(start).toBeDisabled();
    await dialog.getByRole('checkbox', { name: 'I have read this' }).check();

    const downloading = page.waitForEvent('download');
    await start.click();
    expect((await downloading).suggestedFilename()).toMatch(/^immich-journal-/);
    await expect(page.locator('#replace-status')).toHaveText('1 photo uploaded and checked. The originals were not changed.', { timeout: 30_000 });
    await expect(page.locator('#replace-started-rows li')).toContainText('scene.jpg: Uploaded, values copied, and checked. New asset ID');
    await expect(page.locator('#replace-rows tr')).toHaveCount(0);
    const asset = await newAsset(page);
    expect(mock.writes.map(w => w.route)).toEqual(['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'PATCH /albums/{id}']);
    expect(asset).toMatchObject({ isFavorite: true, tags: [{ name: 'Landscape' }] });
    expect(asset.exifInfo).toMatchObject({ rating: 4, description: 'Harbour at dusk', latitude: 38.7 });
    expect(asset.originalFileName).toBe('scene.jpg');
    expect(asset.exifInfo.fileSizeInByte).toBeLessThan(170_000);
    expect(await databaseText(page)).not.toContain('test-write-key');

    // The original goes to the trash after a second confirmation.
    const originalAsset = () => mock.state.assets.find(a => a.dto.originalFileName === 'scene.jpg' && a.dto.id !== asset.id).dto;
    await page.getByRole('button', { name: 'Move 1 original to the trash…' }).click();
    const confirm = page.getByRole('dialog', { name: 'Move originals to the trash' });
    await expect(confirm).toContainText('Immich keeps them in the trash for 30 days');
    await expect(confirm).toContainText('1 of these originals has not been downloaded as a ZIP');
    const trashScan = await new AxeBuilder({ page }).include('#trash-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(trashScan.violations.map(v => v.id)).toEqual([]);
    await expect(confirm.getByRole('button', { name: 'Move 1 original' })).toBeDisabled();
    await confirm.getByRole('checkbox', { name: 'I have read this' }).check();
    await confirm.getByRole('button', { name: 'Move 1 original' }).click();
    await expect(page.locator('#replace-status')).toHaveText('1 photo replaced. The original is in the Immich trash.', { timeout: 30_000 });
    expect(originalAsset().isTrashed).toBe(true);
    await expect(page.locator('#replace-started')).toBeHidden();
    // The record stays, both stored files are gone.
    expect(await page.evaluate(async () => {
      const { stageStore } = await import('./js/immich/stage-store.js');
      const { immich } = await import('./js/immich/client.js');
      const { scopeOf } = await import('./js/immich/replace-plan.js');
      const [job] = await stageStore.jobs(scopeOf(immich.state()));
      return [job.state, await stageStore.blob(job.id, 'original'), await stageStore.blob(job.id, 'candidate'), await stageStore.dropFiles(job.id, { server: 'x', accountId: 'y' }).catch(e => e.message)];
    })).toEqual(['COMPLETE', null, null, 'The files of this photo are still needed.']);

    // A phone uploads the original again.
    const earlier = mock.state.assets.find(a => a.dto.id === originalAsset().id);
    const again = { ...structuredClone({ ...earlier, dto: { ...earlier.dto, id: 'a0000000-0000-4000-8000-0000000abcde', isTrashed: false, isFavorite: false, tags: [], exifInfo: { ...earlier.dto.exifInfo, rating: null, description: '' } } }), albumIds: [], bytes: earlier.bytes, thumbnail: earlier.thumbnail };
    mock.state.assets.push(again);
    await page.locator('#replace-back-btn').click();
    await page.getByRole('button', { name: 'Back to library' }).click();
    await page.getByRole('button', { name: 'Find returned originals' }).click();
    await page.getByRole('button', { name: 'Search the library' }).click();
    await expect(page.locator('#returned-status')).toContainText('1 returned original found in', { timeout: 30_000 });
    await expect(page.locator('#returned-rows li')).toContainText('scene.jpg: original');
    const pageScan = await new AxeBuilder({ page }).include('#returned-page').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(pageScan.violations.map(v => v.id)).toEqual([]);
    await page.getByRole('checkbox', { name: /^scene\.jpg/ }).uncheck();
    await expect(page.getByRole('button', { name: 'Move 0 returned originals to the trash…' })).toBeDisabled();
    await page.getByRole('checkbox', { name: /^scene\.jpg/ }).check();
    await page.getByRole('button', { name: 'Move 1 returned original to the trash…' }).click();
    await page.getByRole('dialog', { name: 'Move returned originals to the trash' }).getByRole('button', { name: 'Move 1 original' }).click();
    await expect(page.locator('#returned-status')).toHaveText('1 returned original moved to the Immich trash. You can restore it in Immich.', { timeout: 30_000 });
    expect(again.dto.isTrashed).toBe(true);
    await expect(page.locator('#returned-rows li')).toHaveCount(0);
    await page.locator('#returned-close-btn').click();
    await openDetailsPage(page);

    await page.getByText('Replaced (1)').click();
    await page.getByRole('button', { name: 'Restore original scene.jpg' }).click();
    await expect(page.locator('#replace-status')).toHaveText('scene.jpg: The original is back from the trash. The new photo is still in Immich too.', { timeout: 30_000 });
    expect(originalAsset().isTrashed).toBe(false);
    expect(mock.writes.slice(-2).map(w => w.route)).toEqual(['DELETE /assets', 'POST /trash/restore/assets']);
  });

  test('Phase 4 end to end: Immich\'s date and place are written into the file, and the photo in Immich holds them @compress @chromium', async ({ page }) => {
    test.skip(!existsSync(`${EXIFTOOL}/exiftool`), 'ExifTool is not in .cache/tools');
    test.setTimeout(150_000);
    await photo.close();
    photo = await startPhotoServer(mock.origin, { exiftoolDir: EXIFTOOL });
    const tagsOf = async bytes => (await (await fetch(`${photo.origin}/api/metadata/read`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes })).json()).tags;
    await openLibrary(page, { app: `${photo.origin}/`, replace: true });
    await importPhotos(page, ['scene.jpg']);
    const panel = page.locator('#metadata-panel');
    if (await panel.getAttribute('open') === null) await panel.locator('summary').click();
    for (const field of ['Capture date and time', 'UTC offset', 'Latitude and longitude', 'Description']) await panel.getByLabel(field, { exact: true }).selectOption('immich');
    await panel.getByRole('button', { name: 'Apply changes' }).click();
    await expect(panel.locator('.metadata-write-status')).toHaveClass(/is-ok/, { timeout: 30_000 });
    await approve(page);
    await page.click('#complete-wizard-btn');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await page.locator('#run-dialog').getByRole('button', { name: /^Replace/ }).click();
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 60_000 });

    const [original, replaced] = [true, false].map(trashed => mock.state.assets.find(a => a.dto.originalFileName === 'scene.jpg' && a.dto.isTrashed === trashed));
    const [before, after] = await Promise.all([original, replaced].map(a => tagsOf(a.bytes)));
    expect(before['ExifIFD:DateTimeOriginal']).toBeUndefined();
    expect(after).toMatchObject({ 'ExifIFD:DateTimeOriginal': '2024:05:18 12:00:00', 'ExifIFD:OffsetTimeOriginal': '+01:00', 'GPS:GPSLatitude': 38.7, 'GPS:GPSLongitudeRef': 'W', 'IFD0:ImageDescription': 'Harbour at dusk' });
    expect(replaced.bytes.length).toBeLessThan(original.bytes.length);
    expect(replaced.dto.exifInfo).toMatchObject({ latitude: 38.7, description: 'Harbour at dusk', rating: 4 });
  });

  test('an answer lost with the connection is resolved after a reload, without a second upload @compress @chromium', async ({ page }) => {
    test.setTimeout(150_000);
    let sent = 0;
    await page.route('**/api/immich/assets', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      sent++;
      await route.fetch();
      return route.abort('connectionreset');
    });
    await page.route('**/api/immich/assets/bulk-upload-check', route => (sent ? route.abort('connectionreset') : route.continue()));
    connection.key = 'test-upload-key';
    await prepareScene(page, connection);
    await expect(page.locator('#replace-readiness')).toContainText('Warning The upload will stop before copying');
    await page.getByRole('button', { name: 'Upload to Immich…' }).click();
    await page.getByRole('checkbox', { name: 'I have read this' }).check();
    await page.getByRole('button', { name: 'Upload 1 photo' }).click();
    await expect(page.locator('#replace-status')).toContainText('0 photos uploaded and checked. 1 not finished. The upload stopped:', { timeout: 30_000 });
    await expect(page.locator('#replace-started-rows li')).toContainText('Outcome of the last request not known');
    await expect(page.locator('#replace-upload-btn')).toBeDisabled();

    await page.unrouteAll();
    await openLibrary(page, connection);
    await openDetailsPage(page);
    await page.getByRole('button', { name: 'Check again scene.jpg' }).click();
    await expect(page.locator('#replace-status')).toHaveText('scene.jpg: Uploaded and checked. The key cannot copy the Immich values.', { timeout: 30_000 });
    expect((await newAsset(page)).originalFileName).toBe('scene.jpg');
    expect(sent).toBe(1);
    expect(mock.writes).toHaveLength(1);

    // The same record with a key that may copy.
    connection.key = 'test-write-key';
    await openLibrary(page, connection);
    await openDetailsPage(page);
    await page.getByRole('button', { name: 'Copy values scene.jpg' }).click();
    await expect(page.locator('#replace-status')).toHaveText('scene.jpg: Uploaded, values copied, and checked.', { timeout: 30_000 });
    expect((await newAsset(page)).exifInfo.rating).toBe(4);
    expect(sent).toBe(1);
  });

  test('one button replaces the photos, the tray follows on other pages, and the originals can be restored @compress', async ({ page }) => {
    test.setTimeout(180_000);
    const downloads = [];
    page.on('download', d => downloads.push(d.suggestedFilename()));
    await openLibrary(page, connection);
    await importPhotos(page, ['scene.jpg', 'orient_6.jpg', 'png_icc.png']);
    const open = async name => {
      await page.locator(`.filmstrip-item[aria-label^="${name},"]`).click();
      await expect(page.locator('#wizard-file-name')).toHaveText(name);
    };
    await open('png_icc.png');
    await page.click('#accept-original-btn');
    for (const name of ['scene.jpg', 'orient_6.jpg']) {
      await open(name);
      await approve(page);
    }
    await page.click('#complete-wizard-btn');
    await expect(page.locator('#ready-title')).toHaveText('2 photos ready');
    await expect(page.locator('#summary-details')).not.toHaveAttribute('open', '');
    await expect(page.locator('#download-report-btn')).toBeHidden();
    const pageScan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(pageScan.violations.map(v => v.id)).toEqual([]);

    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    const dialog = page.getByRole('dialog', { name: 'Replace 2 photos in Immich?' });
    await expect(dialog).toContainText('You can restore them for 30 days.');
    await expect(dialog.getByLabel('Photos at the same time')).toHaveValue('2');
    const dialogScan = await new AxeBuilder({ page }).include('#run-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(dialogScan.violations.map(v => v.id)).toEqual([]);
    expect(mock.writes).toEqual([]);
    await dialog.getByRole('button', { name: 'Replace 2 photos' }).click();
    await expect(page.locator('#run-title')).toHaveText('Replacing photos');
    await expect(page.locator('#ready-card')).toBeHidden();
    await expect(page.locator('.run-now-name').first()).toHaveText('scene.jpg');
    await expect(page.locator('.run-now-step').first()).toHaveText(/…$/);
    await expect(page.locator('.run-now img').first()).toHaveAttribute('src', /./);

    // The run goes on while the user is on another page.
    await page.locator('#gallery-title').evaluate(async () => (await import('./js/immich/connection-ui.js')).openLibrary());
    const tray = page.getByRole('region', { name: 'Replacement in Immich' });
    await expect(tray).toContainText(/Replacing photos: \d of 2 done/);
    const trayScan = await new AxeBuilder({ page }).include('#replace-tray').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(trayScan.violations.map(v => v.id)).toEqual([]);
    await expect(tray).toContainText('1 of 2 photos replaced', { timeout: 60_000 });
    await tray.getByRole('button', { name: 'Show' }).click();
    await expect(tray).toBeHidden();
    await expect(page.locator('#run-title')).toHaveText('1 of 2 photos replaced');
    await expect(page.locator('#run-problems li')).toHaveText('orient_6.jpg: The new file is not smaller than the original. The original was not changed.');
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'no sideways scroll on a phone').toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    const original = mock.state.assets.find(a => a.dto.id === 'a0000000-0000-4000-8000-000000000001').dto;
    expect(original.isTrashed).toBe(true);
    expect(mock.writes.map(w => w.route)).toEqual(['POST /assets', 'PUT /assets/copy', 'PATCH /assets/{id}', 'PUT /tags/assets', 'PATCH /albums/{id}', 'PUT /assets/{id}/metadata', 'DELETE /assets']);
    expect(downloads, 'no journal is saved by itself').toEqual([]);

    // The list has the replaced photo, and restores just that one.
    const row = page.locator('#history-rows tr');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('scene.jpg');
    await expect(row).toContainText('2024-05-18 12:00');
    await expect(row.locator('img')).toHaveAttribute('src', /^blob:/);
    const listScan = await new AxeBuilder({ page }).include('#history-card').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(listScan.violations.map(v => v.id)).toEqual([]);
    await page.locator('#history-text').fill('nothing');
    await expect(page.locator('#history-empty')).toHaveText('No photo matches the filter.');
    await page.locator('#history-text').fill('SCENE');
    await page.getByRole('button', { name: 'Restore the original of scene.jpg' }).click();
    await expect(page.locator('#history-status')).toHaveText('scene.jpg: The original is back from the trash. The new photo is still in Immich too.', { timeout: 30_000 });
    expect(original.isTrashed).toBe(false);
    await expect(row).toContainText('Original restored');
    await page.locator('#history-state').selectOption('replaced');
    await expect(row).toHaveCount(0);
    await page.locator('#history-state').selectOption('any');

    await page.getByRole('button', { name: 'Clear the list…' }).click();
    const clear = page.getByRole('dialog', { name: 'Clear the list of replaced photos?' });
    await expect(clear).toContainText('This removes 1 photo from the list in this browser. Nothing changes in Immich.');
    await clear.getByRole('button', { name: 'Clear the list' }).click();
    await expect(page.locator('#history-status')).toHaveText('1 photo removed from the list.');
    await expect(page.locator('#history-title')).toHaveText('Replaced photos (0)');

    await page.getByRole('button', { name: 'Choose more photos' }).click();
    await expect(page.locator('#view-gallery')).toBeVisible();
    // The photo that cannot be replaced left the compressor too, and so did the
    // one whose original was accepted.
    await expect(page.locator('#gallery-return-btn')).toBeHidden();

    // A photo added in Immich meanwhile shows after "Refresh".
    const fresh = page.getByRole('checkbox', { name: 'Select fresh.jpg', exact: true });
    await expect(page.locator('#gallery-status')).toContainText('loaded');
    const copy = structuredClone(mock.state.assets.find(a => a.dto.originalFileName === 'scene.jpg').dto);
    mock.state.assets.push({ ...mock.state.assets[0], dto: { ...copy, id: 'a0000000-0000-4000-8000-000000000777', originalFileName: 'fresh.jpg' } });
    await expect(fresh).toHaveCount(0);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(fresh).toHaveCount(1);
  });

  test('a PNG is replaced by its JPEG @compress @chromium', async ({ page }) => {
    await openLibrary(page, connection);
    await importPhotos(page, ['alpha_scene.png']);
    await page.selectOption('#output-format', 'image/jpeg');
    await expect(page.locator('#convert-list')).toContainText('alpha_scene.jpg');
    await page.click('#convert-confirm-btn');
    await approve(page);
    await page.click('#complete-wizard-btn');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    const dialog = page.getByRole('dialog', { name: 'Replace 1 photo in Immich?' });
    await expect(dialog).toContainText('1 photo will change from PNG to JPEG.');
    await dialog.getByRole('button', { name: 'Replace 1 photo' }).click();
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 60_000 });
    const [original, replaced] = [true, false].map(trashed => mock.state.assets.find(a => a.dto.originalFileName.startsWith('alpha_scene.') && a.dto.isTrashed === trashed));
    expect([original.dto.originalFileName, replaced.dto.originalFileName, replaced.dto.originalMimeType]).toEqual(['alpha_scene.png', 'alpha_scene.jpg', 'image/jpeg']);
    expect([...replaced.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    await expect(page.locator('#history-rows tr')).toContainText('alpha_scene.png');
  });

  test('the text in a PNG goes into the description when it is converted @compress @chromium', async ({ page }) => {
    test.skip(!existsSync(`${EXIFTOOL}/exiftool`), 'ExifTool is not in .cache/tools');
    await photo.close();
    photo = await startPhotoServer(mock.origin, { exiftoolDir: EXIFTOOL });
    const all = defaultLibrary();
    const bytes = Buffer.from(makePng(200, 150, 2, 8, rowsOf(200, 150, (x, y) => [(x * 7919 + y * 104729) % 251, x, y]), { before: [chunk('tEXt', Buffer.from('Comment\0from a test', 'latin1'))] }));
    mock.reset({ library: { ...all, assets: [{ n: 50, name: 'shot.png', bytes, mime: 'image/png', taken: '2024-05-18T09:00:00.000Z', description: 'A receipt' }] } });
    await openLibrary(page, { app: `${photo.origin}/`, replace: true });
    await importPhotos(page, ['shot.png']);
    const webp = await page.locator('#output-format option[value="image/webp"]').isEnabled();
    await page.selectOption('#output-format', webp ? 'image/webp' : 'image/jpeg');
    const add = page.getByRole('checkbox', { name: 'Add the text in the PNG to the description' });
    await expect(add).toBeChecked();
    await expect(page.locator('.convert-description')).toHaveText('A receipt\nComment: from a test');
    await add.uncheck();
    await expect(page.locator('.convert-description')).toHaveCount(0);
    await add.check();
    await page.click('#convert-confirm-btn');
    await expect(page.locator('#metadata-panel-badge')).toHaveText('1 change');
    // Going back to PNG takes the description back too.
    await page.selectOption('#output-format', 'image/png');
    await expect(page.locator('#metadata-panel-badge')).toBeHidden();
    await page.selectOption('#output-format', webp ? 'image/webp' : 'image/jpeg');
    await expect(add).toBeVisible();
    await page.click('#convert-confirm-btn');
    await approve(page);
    await page.click('#complete-wizard-btn');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await page.locator('#run-dialog').getByRole('button', { name: /^Replace/ }).click();
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 60_000 });
    const replaced = mock.state.assets.find(a => !a.dto.isTrashed);
    expect(replaced.dto.exifInfo.description).toBe('A receipt\nComment: from a test');
    expect(replaced.bytes.includes('from a test')).toBe(true);
  });

  test('a photo left behind by a closed tab is offered in the tray, the list and a new batch, and finished @compress', async ({ page }) => {
    test.setTimeout(150_000);
    await prepareScene(page, connection);
    mock.setFault('PUT /assets/copy', { status: 500 });
    await page.locator('#replace-back-btn').click();
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await page.getByRole('button', { name: 'Replace 1 photo' }).click();
    await expect(page.locator('#run-title')).toHaveText('0 of 1 photo replaced', { timeout: 60_000 });
    await expect(page.locator('#run-text')).toContainText('It stopped early:');
    mock.clearFaults();
    const tray = page.getByRole('region', { name: 'Replacement in Immich' });
    const dialog = page.getByRole('dialog', { name: 'Finish replacing 1 photo?' });
    // Connected read only, the button says why it cannot go on.
    await openLibrary(page, { ...connection, replace: false, key: 'test-write-key' });
    await tray.getByRole('button', { name: 'Finish' }).click();
    await expect(page.locator('#history-status')).toHaveText('You are connected read only. Connect again and choose "Replace originals".');

    await openLibrary(page, connection);
    await expect(tray).toContainText('1 photo from earlier is not finished');
    await expect(tray.getByRole('button', { name: 'Finish' })).toBeInViewport();
    await tray.getByRole('button', { name: 'Finish' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // A new batch has to wait, and the message has the button too.
    await importPhotos(page, ['orient_6.jpg']);
    await approve(page);
    await page.click('#complete-wizard-btn');
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await expect(page.locator('#ready-problem')).toHaveText('Photos from earlier are not finished. Finish them first.');
    await page.getByRole('button', { name: 'Finish them now' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(scan.violations.map(v => v.id)).toEqual([]);

    // So has the photo in the list.
    await expect(page.locator('#history-rows tr')).toContainText('Not finished');
    if (process.env.SHOT) await page.screenshot({ path: '.cache/tmp/finish.png' });
    await page.getByRole('button', { name: 'Finish replacing scene.jpg' }).click();
    await dialog.getByRole('button', { name: 'Finish 1 photo' }).click();
    await expect(page.locator('#run-title')).toHaveText('1 photo replaced', { timeout: 60_000 });
    expect(mock.writes.filter(w => w.route === 'POST /assets')).toHaveLength(1);
  });

  test('a replacement that cannot finish can be given up, and the last copy of an original is offered @compress @chromium', async ({ page }) => {
    test.setTimeout(150_000);
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await prepareScene(page, connection);
    mock.setFault('PUT /assets/copy', { status: 500 });
    await page.locator('#replace-back-btn').click();
    await page.getByRole('button', { name: 'Replace in Immich' }).click();
    await page.getByRole('button', { name: 'Replace 1 photo' }).click();
    await expect(page.locator('#run-title')).toHaveText('0 of 1 photo replaced', { timeout: 60_000 });
    mock.clearFaults();
    // Somebody deleted the original for good meanwhile.
    const at = mock.state.assets.findIndex(a => a.dto.id === 'a0000000-0000-4000-8000-000000000001');
    mock.state.assets.splice(at, 1);
    const row = page.locator('#history-rows tr');
    await page.getByRole('button', { name: 'Give up replacing scene.jpg' }).click();
    await expect(row).toContainText('Stopped, not replaced');
    await expect(row).toContainText('This browser still has a copy');
    expect(dialogs[0]).toContain('End the replacement of scene.jpg?');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save the original of scene.jpg' }).click();
    expect((await download).suggestedFilename()).toBe('scene.jpg');
    await expect(page.locator('#history-status')).toHaveText('scene.jpg was handed to the browser as a download.');
    if (process.env.SHOT) await page.locator('#history-card').screenshot({ path: '.cache/shot-giveup.png' });
    await page.locator('#history-details-btn').click();
    await page.getByRole('button', { name: 'Remove scene.jpg' }).click();
    await expect(page.locator('#replace-started')).toBeHidden();
    expect(dialogs[1]).toContain('the last copy');
    expect(mock.writes.filter(w => w.route.startsWith('DELETE'))).toEqual([]);
  });
});

test('the list of replaced photos opens from the library and shows fifteen on a page', async ({ page }) => {
  await openLibrary(page);
  await page.getByRole('button', { name: 'Replaced photos (0)' }).click();
  await expect(page.locator('#history-empty')).toHaveText('No photos replaced yet.');
  // Records of 32 replacements, as the journal would report them.
  await page.evaluate(() => {
    const id = n => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const detail = Array.from({ length: 32 }, (_, i) => {
      const at = new Date(Date.UTC(2026, 11, 1, 12, i)).toISOString();
      return {
        id: `job-${i}`, state: 'COMPLETE', updatedAt: at, source: { assetId: id(1), name: `photo_${i + 1}.jpg` },
        snapshot: { localDateTime: '2024-05-18T12:00:00.000Z' },
        events: [{ state: 'UPLOADED', at, assetId: id(1) }, { state: 'TRASHED', at }],
      };
    });
    document.dispatchEvent(new CustomEvent('replacechange', { detail }));
  });
  const rows = page.locator('#history-rows tr');
  await expect(rows).toHaveCount(15);
  await expect(rows.first()).toContainText('photo_32.jpg');
  await expect(page.locator('#history-page')).toHaveText('Page 1 of 3');
  await expect(page.locator('#history-prev')).toBeDisabled();
  await page.locator('#history-next').click();
  await page.locator('#history-next').click();
  await expect(rows).toHaveCount(2);
  await expect(page.locator('#history-next')).toBeDisabled();
  await page.locator('#history-text').fill('photo_3');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#history-pages')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'no sideways scroll on a phone').toBeLessThanOrEqual(0);
  await page.locator('#history-back-btn').click();
  await expect(page.locator('#view-gallery')).toBeVisible();
});

test('an accepted original leaves the compressor on the way to the library, without a replacement @compress @chromium', async ({ page }) => {
  await openLibrary(page);
  await importPhotos(page, ['scene.jpg', 'orient_6.jpg']);
  await page.locator('.filmstrip-item[aria-label^="orient_6.jpg,"]').click();
  await expect(page.locator('#wizard-file-name')).toHaveText('orient_6.jpg');
  await page.click('#accept-original-btn');
  await expect(page.locator('#accepted-label')).toHaveText('Reviewed (1)');
  await page.click('#wizard-library-btn');
  const back = page.locator('#gallery-return-btn');
  await expect(back).toHaveText('Return to compressor (1)');
  await back.click();
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  await page.click('#wizard-start-btn');
  await expect(page.locator('#start-return-text')).toHaveText('1 photo is still open in the compressor.');
  await page.click('#start-return-btn');
  await page.click('#accept-original-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#ready-title')).toHaveText('No photos changed');
  await page.click('#summary-library-btn');
  await expect(page.locator('#view-gallery')).toBeVisible();
  await expect(back).toBeHidden();
});
