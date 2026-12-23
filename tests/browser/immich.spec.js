// A02, A03 and A04: the Immich connection form, the library gallery and the
// verified download into the compressor, in real browsers. The page is served
// by the photo server on 4176, which passes calls through to the mock Immich
// v4.0.0 server on 4174 (S02, playwright.config.js). The large library is
// behind the photo server on 4177.
import { test, expect } from '../helpers/tagged-user-agent.js';
import { skipCompressTestsWithoutWorkerCanvas, databaseText } from '../helpers/browser.js';

const MOCK = 'http://127.0.0.1:4174';
const APP = 'http://127.0.0.1:4176/';
const LARGE_APP = 'http://127.0.0.1:4177/';
const KEY = 'test-read-key';

async function connect(page, key = KEY, { app = APP } = {}) {
  await page.goto(app);
  await page.getByRole('tab', { name: 'Immich library' }).click();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeEnabled();
  await page.locator('#immich-api-key').fill(key);
  await page.getByRole('button', { name: 'Test and connect' }).click();
}

async function openLibrary(page, app = APP) {
  await connect(page, KEY, { app });
  await page.getByRole('button', { name: 'Open library' }).click();
  await expect(page.locator('#gallery-status')).toContainText('loaded');
}

const cardNames = page => page.locator('#gallery-grid .gallery-card-name').allTextContents();

// Requests this test sent, read from the mock's log by user agent and time.
// The photo server forwards the browser's user agent. Each test has its own
// (helpers/tagged-user-agent.js), so tests running at the same time in the
// same browser are not counted here.
async function requestsSince(page, request, started) {
  const ua = await page.evaluate(() => navigator.userAgent);
  const log = await (await request.get(`${MOCK}/__mock/log`)).json();
  return {
    requests: log.requests.filter(r => r.userAgent === ua && r.time >= started),
    writes: log.writes,
  };
}

test('local files stay the default source', async ({ page }) => {
  await page.goto(APP);
  await expect(page.getByRole('tab', { name: 'Local files' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#dropzone')).toBeVisible();
  await expect(page.locator('#immich-connect-form')).toBeHidden();
});

test('connect: version, account and permissions are shown, and the key is cleared from the field', async ({ page }) => {
  await connect(page);
  await expect(page.locator('#immich-connected')).toBeVisible();
  await expect(page.locator('#immich-fact-server')).toHaveText(MOCK);
  await expect(page.locator('#immich-fact-version')).toHaveText('4.0.0 (tested)');
  await expect(page.locator('#immich-fact-account')).toHaveText('Test Owner (owner@example.test)');
  await expect(page.locator('#immich-permission-rows tr')).toHaveCount(8);
  await expect(page.locator('#immich-permission-rows')).not.toContainText('Missing');
  await expect(page.locator('#immich-warnings li')).toHaveCount(0);
  await expect(page.locator('#immich-api-key')).toHaveValue('');
  await expect(page.locator('#immich-connect-form')).toBeHidden();
});

test('a wrong key is reported and nothing connects', async ({ page }) => {
  await connect(page, 'wrong-key');
  await expect(page.locator('#immich-connect-result')).toContainText('API key not accepted');
  await expect(page.locator('#immich-connected')).toBeHidden();
});

test('the key is in no browser storage after connecting and disconnecting', async ({ page }) => {
  const logs = [];
  page.on('console', m => logs.push(m.text()));
  // An address remembered by an earlier version is removed.
  await page.goto(APP);
  await page.evaluate(() => localStorage.setItem('immich.serverUrl', 'https://old.example'));
  await connect(page);
  await expect(page.locator('#immich-connected')).toBeVisible();
  const stored = await page.evaluate(async () => {
    const all = [];
    for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) all.push(s.key(i), s.getItem(s.key(i)));
    return { all, cookie: document.cookie, url: location.href };
  });
  // Nothing about Immich; the remaining entries are layout preferences.
  expect(stored.all.filter(v => /immich/i.test(v))).toEqual([]);
  expect(stored.all.some(v => v.includes(KEY))).toBe(false);
  // Prepared photos live in IndexedDB; replace.spec.js checks it when full.
  expect(await databaseText(page)).not.toContain(KEY);
  expect(stored.cookie).not.toContain(KEY);
  expect(stored.url).not.toContain(KEY);
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.locator('#immich-connect-result')).toContainText('Disconnected');
  expect(logs.join('\n')).not.toContain(KEY);
  expect(await page.content()).not.toContain(KEY);
});

// Playwright's Windows WebKit sends same-origin cookies despite
// credentials: 'omit'. The photo server drops them, so every browser
// connects with the key alone.
test('a login cookie on the page never reaches Immich', async ({ page, request }) => {
  const started = Date.now();
  await page.goto(APP);
  await page.evaluate(() => { document.cookie = 'immich_access_token=test-session-token; path=/'; });
  await connect(page);
  await expect(page.locator('#immich-connected')).toBeVisible();
  const { requests } = await requestsSince(page, request, started);
  expect(requests.length).toBeGreaterThan(0);
  for (const r of requests) expect(r.cookie, r.route).toBe(false);
});

test.describe('gallery', () => {
  test('loads JPEG and PNG photos, largest first, with thumbnails and badges', async ({ page }) => {
    await openLibrary(page);
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '11');
    const names = await cardNames(page);
    expect(names[0]).toBe('mesh-gradient-2000x1225.jpg');
    for (const hidden of ['real.webp', 'clip.mp4', 'archived.jpg', 'trashed.jpg', 'locked.jpg', 'live.mov']) expect(names).not.toContain(hidden);
    await expect(page.locator('#gallery-local-note')).toBeHidden();
    const thumb = page.locator('.gallery-card').first().locator('img');
    await expect(thumb).toHaveAttribute('src', /^blob:/);
    const edited = page.locator('.gallery-card', { hasText: 'edited.jpg' });
    await expect(edited.locator('.gallery-badge')).toHaveText(['Edited']);
    const shared = page.locator('.gallery-card', { hasText: 'shared-album-photo.jpg' });
    await expect(shared.locator('.gallery-badge')).toHaveText(['Shared']);
  });

  test('server and local filters', async ({ page }) => {
    await openLibrary(page);
    await page.locator('#gallery-album').selectOption({ label: 'Trips (2)' });
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '2');
    expect((await cardNames(page)).sort()).toEqual(['orient_6.jpg', 'scene.jpg']);

    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '11');
    await page.getByLabel('Other formats').check();
    await page.getByLabel(/Hide protected assets/).check();
    await page.getByRole('button', { name: 'Apply' }).click();
    const names = await cardNames(page);
    expect(names).not.toContain('real.webp');
    for (const p of ['edited.jpg', 'external.jpg', 'live.jpg', 'stack-primary.jpg', 'shared-album-photo.jpg']) expect(names).not.toContain(p);
    expect(names).toContain('scene.jpg');

    await page.getByLabel(/Hide protected assets/).uncheck();
    await page.getByLabel('Include archived').check();
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '13');
  });

  test('sort by file name reorders the loaded assets', async ({ page }) => {
    await openLibrary(page);
    await page.locator('#gallery-sort').selectOption('name-asc');
    await expect(page.locator('#gallery-grid .gallery-card-name').first()).toHaveText('alpha_scene.png');
  });

  test('selection: shift-click range, totals, hidden selections, deselect unsupported', async ({ page }) => {
    await openLibrary(page);
    const boxes = page.locator('#gallery-grid .gallery-card input[type=checkbox]');
    await boxes.nth(0).check();
    await boxes.nth(2).click({ modifiers: ['Shift'] });
    await expect(page.locator('#gallery-selection-summary')).toContainText('3 selected');
    await expect(page.locator('.gallery-card.is-selected')).toHaveCount(3);

    // A filter that hides selected assets keeps them selected and counts them.
    await page.locator('#gallery-filename').fill('scene');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.locator('#gallery-selection-summary')).toContainText('hidden by filters');

    await page.getByRole('button', { name: 'Deselect all' }).click();
    await expect(page.locator('#gallery-selection-summary')).toHaveText('Nothing selected');

    await page.locator('#gallery-filename').fill('');
    await page.getByLabel('Other formats').check();
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.getByRole('button', { name: 'Select shown' }).click();
    await expect(page.locator('#gallery-selection-summary')).toContainText('12 selected');
    await expect(page.locator('#gallery-selection-summary')).toContainText('1 unsupported');
    await page.getByRole('button', { name: 'Deselect unsupported' }).click();
    await expect(page.getByRole('button', { name: 'Deselect unsupported' })).toBeHidden();
    await expect(page.locator('#gallery-selection-summary')).toContainText('11 selected');
    await expect(page.locator('#gallery-open-btn')).toBeEnabled();
    await page.getByRole('button', { name: 'Deselect all' }).click();
    await expect(page.locator('#gallery-open-btn')).toBeDisabled();
  });

  test('the toolbar stays on one row and the thumbnails keep their height at every width', async ({ page }) => {
    await openLibrary(page);
    // Shown only when the server has ExifTool, and they need room too.
    await page.evaluate(() => { for (const n of document.querySelectorAll('[data-needs-metadata]')) n.hidden = false; });
    const check = async (width, label) => {
      const m = await page.evaluate(() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        return {
          toolbar: box('.gallery-toolbar').height, grid: box('#gallery-grid').height, bar: box('.gallery-selection-bar').height,
          sideways: document.documentElement.scrollWidth - innerWidth,
          cut: [...document.querySelectorAll('.gallery-toolbar > *')].filter(n => n.getBoundingClientRect().right > box('.gallery-main').right + 1).length,
        };
      });
      expect(m.toolbar, `toolbar, ${label}`).toBeLessThan(60);
      expect(m.grid, `thumbnails, ${label}`).toBeGreaterThan(380);
      expect(m.bar, `selection bar, ${label}`).toBeLessThan(width < 500 ? 145 : 100);
      expect(m.sideways, `sideways scroll, ${label}`).toBeLessThanOrEqual(0);
      expect(m.cut, `controls cut off, ${label}`).toBe(0);
    };
    for (const width of [360, 700, 920, 1100, 1280]) {
      await page.setViewportSize({ width, height: 720 });
      await check(width, `${width} px`);
    }
    // With photos in the compressor there is one more button.
    await page.evaluate(() => { document.getElementById('gallery-return-btn').hidden = false; });
    await page.setViewportSize({ width: 920, height: 720 });
    await check(920, '920 px with the button back');

    // The details take the place of the filters while they are open.
    await page.setViewportSize({ width: 920, height: 720 });
    await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
    await expect(page.locator('#gallery-details')).toBeVisible();
    await expect(page.locator('.gallery-filters')).toBeHidden();
    await check(920, '920 px with details');
    await page.getByRole('button', { name: 'Close details' }).click();
    await expect(page.locator('.gallery-filters')).toBeVisible();
  });

  test('details drawer shows Immich values, albums and tags', async ({ page }) => {
    await openLibrary(page);
    await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
    const drawer = page.locator('#gallery-details');
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Harbour at dusk');
    await expect(drawer).toContainText('38.70000, -9.14000');
    await expect(drawer).toContainText('Europe/Lisbon');
    await expect(drawer).toContainText('4 of 5');
    await expect(drawer.locator('ul').first()).toHaveText('Trips');
    await expect(drawer).toContainText('Landscape');
    await expect(drawer.locator('img')).toHaveAttribute('src', /^blob:/);
    await page.getByRole('button', { name: /^Details: edited\.jpg / }).click();
    await expect(drawer).toContainText('Has edits in Immich');
    await page.getByRole('button', { name: 'Close details' }).click();
    await expect(drawer).toBeHidden();
  });

  test('browsing sends only reads, with the key and without cookies', async ({ page, request }) => {
    const started = Date.now();
    await openLibrary(page);
    await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
    await expect(page.locator('#gallery-details')).toContainText('Harbour at dusk');
    const { requests, writes } = await requestsSince(page, request, started);
    expect(writes).toEqual([]);
    const api = requests.filter(r => r.route);
    expect(api.length).toBeGreaterThan(5);
    for (const r of api) {
      expect(['GET', 'POST'].includes(r.method), r.route).toBe(true);
      if (r.method === 'POST') expect(r.route).toBe('POST /search/metadata');
      expect(r.cookie, r.route).toBe(false);
      if (!['GET /server/ping', 'GET /server/version'].includes(r.route)) expect(r.keyName, r.route).toBe('Read only');
    }
    expect(api.some(r => r.route === 'GET /assets/{id}/original')).toBe(false);
  });

  test('disconnect clears the gallery and returns to the connection form', async ({ page }) => {
    await openLibrary(page);
    await page.locator('#gallery-grid .gallery-card input[type=checkbox]').first().check();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.locator('#view-upload')).toBeVisible();
    await expect(page.locator('#immich-connect-form')).toBeVisible();
    await expect(page.locator('#immich-connect-result')).toContainText('Disconnected');
    expect(await page.locator('#gallery-grid .gallery-card').count()).toBe(0);
    await expect(page.locator('#gallery-selection-summary')).toHaveText('Nothing selected');
  });

  test('the library fits the window: the filters, thumbnails and details scroll, not the page', async ({ page }) => {
    for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 680 }]) {
      await page.setViewportSize(size);
      await openLibrary(page, LARGE_APP);
      await page.locator('.gallery-card-open').first().click();
      await expect(page.locator('#gallery-details')).toBeVisible();
      const pageScroll = await page.evaluate(() => document.scrollingElement.scrollHeight - window.innerHeight);
      expect(pageScroll, `page scroll at ${size.width} x ${size.height}`).toBeLessThanOrEqual(0);
      const grid = await page.locator('#gallery-grid').evaluate(g => ({ height: g.clientHeight, scrolls: g.scrollHeight > g.clientHeight }));
      expect(grid.scrolls).toBe(true);
      expect(grid.height, 'at least one row of thumbnails is visible').toBeGreaterThan(222);
      // The last filter control is reachable inside the filters column.
      const reset = page.locator('#gallery-filter-form button[type="reset"]');
      await reset.scrollIntoViewIfNeeded();
      await expect(reset).toBeInViewport();
    }
  });

  test('paging: pages load as the grid scrolls, and Load all fetches the rest', async ({ page }) => {
    await openLibrary(page, LARGE_APP);
    await expect(page.locator('#gallery-status')).toContainText('250 assets loaded so far');
    // The default format filter is local, so the note says what it covers.
    await expect(page.locator('#gallery-local-note')).toBeVisible();
    // Only the cards near the visible rows are in the page.
    expect(await page.locator('#gallery-grid .gallery-card').count()).toBeLessThan(120);

    await page.locator('#gallery-grid').evaluate(g => { g.scrollTop = g.scrollHeight; });
    await expect(page.locator('#gallery-status')).toContainText('500 assets loaded so far');

    await page.getByRole('button', { name: 'Load all' }).click();
    await expect(page.locator('#gallery-status')).toContainText('All 1,212 matching assets loaded. Showing 1,211.', { timeout: 20_000 });
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '1211');
    await expect(page.locator('#gallery-local-note')).toBeHidden();
    await page.locator('#gallery-grid').evaluate(g => { g.scrollTop = 0; });
    await expect(page.locator('.gallery-card[data-asset-id] .gallery-card-name', { hasText: 'mesh-gradient' })).toBeVisible();
    const firstTop = await page.locator('.gallery-card', { hasText: 'mesh-gradient-2000x1225.jpg' }).evaluate(c => c.style.top);
    expect(firstTop, 'the largest file is in the first row').toBe('0px');
  });
});

// A04. The thumbnail step of reading a file needs OffscreenCanvas in a worker,
// so these skip in Windows WebKit like the other @compress tests.
test.describe('download into the compressor', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
  });

  const select = (page, name) => page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check();

  test('verified originals open in the compressor, marked as Immich, with reads only @compress', async ({ page, request }) => {
    const started = Date.now();
    await openLibrary(page);
    await select(page, 'scene.jpg');
    await select(page, 'png_icc.png');
    await page.getByRole('button', { name: 'Open in compressor' }).click();
    await expect(page.locator('#view-wizard')).toBeVisible();
    await expect(page.locator('#wizard-file-name')).toHaveText(/^(scene\.jpg|png_icc\.png)$/);
    await expect(page.locator('.filmstrip-item')).toHaveCount(2);

    const { requests, writes } = await requestsSince(page, request, started);
    expect(writes).toEqual([]);
    const originals = requests.filter(r => r.route === 'GET /assets/{id}/original');
    expect(originals).toHaveLength(2);
    for (const r of originals) {
      expect(r.query).toBe('?edited=false');
      expect(r.cookie).toBe(false);
      expect(r.keyName).toBe('Read only');
    }

    // The queue marks where each file came from.
    await expect(page.locator('#queue-list .queue-source')).toHaveText(['Immich', 'Immich']);
  });

  test('the library can be reached from the compressor and the summary, and the photos there stay @compress', async ({ page }) => {
    await openLibrary(page);
    await expect(page.getByRole('button', { name: /^Return to compressor/ })).toBeHidden();
    await select(page, 'scene.jpg');
    await page.getByRole('button', { name: 'Open in compressor' }).click();
    await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
    await page.getByRole('button', { name: 'Accept Compressed' }).click();
    await page.locator('#complete-wizard-btn').click();
    await expect(page.locator('#view-summary')).toBeVisible();

    await page.getByRole('button', { name: 'Back to library' }).click();
    await expect(page.locator('#gallery-title')).toBeFocused();
    await expect(page.locator('#gallery-selection-summary')).toHaveText('Nothing selected');
    await page.getByRole('button', { name: 'Return to compressor (1)' }).click();
    await expect(page.locator('#view-summary')).toBeVisible();

    await page.getByRole('button', { name: 'Back to library' }).click();
    await select(page, 'png_icc.png');
    await page.getByRole('button', { name: 'Open in compressor' }).click();
    await expect(page.locator('#wizard-file-name')).toHaveText('png_icc.png');
    await expect(page.locator('.filmstrip-item')).toHaveCount(2);

    // On a narrow screen the button shows only its icon.
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.getByRole('button', { name: 'Return to compressor (2)' }).click();
    await expect(page.locator('#wizard-file-name')).toHaveText('png_icc.png');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // The first decision is kept. Without a connection there is no library.
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('#gallery-disconnect-btn').click();
    await page.locator('#source-tab-local').click();
    await page.locator('#start-wizard-btn').click();
    await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
    await expect(page.locator('#wizard-library-btn')).toBeHidden();
  });

  test('damaged downloads are refused and listed, and nothing reaches the queue @compress', async ({ page }) => {
    // On this mock orient_6.jpg drops the connection and p3_scene.jpg has a
    // flipped byte (playwright.config.js, --damage).
    await openLibrary(page, LARGE_APP);
    await page.locator('#gallery-album').selectOption({ label: 'Family (2)' });
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.locator('#gallery-grid-inner')).toHaveAttribute('data-count', '2');
    await page.getByRole('button', { name: 'Select shown' }).click();
    await page.getByRole('button', { name: 'Open in compressor' }).click();
    const box = page.locator('#gallery-import');
    await expect(box).toContainText('0 originals verified and added to the compressor. 2 failed');
    await expect(page.locator('#gallery-import-failures li')).toHaveCount(2);
    await expect(box).toContainText('p3_scene.jpg: The SHA-1 of the downloaded bytes differs');
    await expect(box).toContainText(/orient_6\.jpg: The (connection dropped|download stopped early)/);
    await expect(page.locator('#gallery-import-continue-btn')).toBeHidden();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(box).toBeHidden();
    await expect(page.locator('#view-gallery')).toBeVisible();
  });
});
