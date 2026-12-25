// S02: the two ways the app runs, in real browsers.
//
// Servers (playwright.config.js):
// - http://127.0.0.1:4173/ serves static/ as plain files: browser-only mode,
//   as on GitHub Pages. Its only policy is the meta tag in index.html.
// - http://127.0.0.1:4176/ is the photo server in front of the mock Immich
//   server on 4174: server mode, with the header policy.
// - http://127.0.0.1:4178/ is a photo server without IMMICH_URL.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFileSync } from 'node:fs';
import { compressInWorker, fixturePath, waitForQueueReady } from '../helpers/browser.js';
import { jpegSize } from '../helpers/image-meta.js';

const STATIC = 'http://127.0.0.1:4173/';
const SERVER = 'http://127.0.0.1:4176/';
const BARE = 'http://127.0.0.1:4178/';

async function injectInlineScript(page) {
  return page.evaluate(() => new Promise(resolve => {
    window.__inlineRan = false;
    document.addEventListener('securitypolicyviolation', e => resolve({ ran: window.__inlineRan, directive: e.effectiveDirective }), { once: true });
    const s = document.createElement('script');
    s.textContent = 'window.__inlineRan = true';
    document.body.appendChild(s);
    setTimeout(() => resolve({ ran: window.__inlineRan, directive: null }), 2000);
  }));
}

async function openImmichTab(page, url) {
  const requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  await page.goto(url);
  await page.getByRole('tab', { name: 'Replace photos' }).click();
  return requests;
}

test('browser-only: the Immich tab says it needs the photo server, and its controls are off', async ({ page }) => {
  const requests = await openImmichTab(page, STATIC);
  await expect(page.locator('#immich-mode-note')).toContainText('browser-only mode');
  await expect(page.locator('#immich-mode-note a')).toHaveText('Read how to run the photo server.');
  await expect(page.locator('#immich-api-key')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeDisabled();
  await expect(page.locator('#immich-server-address')).toHaveText('Not available');
  await expect(page.locator('#immich-exiftool-group')).toBeHidden();
  // Local files still work.
  await page.getByRole('tab', { name: 'Local files' }).click();
  await page.locator('#sample-btn').click();
  await expect(page.locator('#queue-list > *')).toHaveCount(1);
  expect(requests.filter(p => p.startsWith('/api/'))).toEqual(['/api/status']);
});

test('browser-only: the meta policy blocks an injected inline script', async ({ page }) => {
  await page.goto(STATIC);
  const r = await injectInlineScript(page);
  expect(r.ran).toBe(false);
  expect(r.directive).toMatch(/script-src/);
});

test('server mode: the Immich address comes from the server, and the form is on', async ({ page }) => {
  await openImmichTab(page, SERVER);
  await expect(page.locator('#immich-server-address')).toHaveText('http://127.0.0.1:4174');
  await expect(page.locator('#immich-mode-note')).toBeHidden();
  await expect(page.locator('#immich-api-key')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeEnabled();
});

// S04. The server on 4176 uses the ExifTool in .cache/tools when it was
// downloaded; the one on 4178 names a program that does not exist.
test('server mode: the Immich tab shows the ExifTool the server found', async ({ page }) => {
  const status = await (await page.request.get(`${SERVER}api/status`)).json();
  test.skip(!status.exiftool.available, `No ExifTool for this server: ${status.exiftool.message}`);
  await openImmichTab(page, SERVER);
  await expect(page.locator('#immich-exiftool')).toHaveText(`ExifTool ${status.exiftool.version} (tested)`);
  await expect(page.locator('#immich-exiftool')).not.toHaveClass(/is-warning/);
});

test('server mode: a missing ExifTool is explained, and the rest of the tab still works', async ({ page }) => {
  await openImmichTab(page, BARE);
  await expect(page.locator('#immich-exiftool')).toHaveText(/^Not available\. EXIFTOOL_PATH does not name a program that exists\. Metadata editing needs ExifTool/);
  await expect(page.locator('#immich-exiftool')).toHaveClass(/is-warning/);
});

// M01b. Firefox and WebKit send `Origin: null` on these posts, so the routes
// are called from a real page in each browser.
test('server mode: the page can read and write metadata through the photo server', async ({ page }) => {
  const status = await (await page.request.get(`${SERVER}api/status`)).json();
  test.skip(!status.exiftool.available, `No ExifTool for this server: ${status.exiftool.message}`);
  await page.goto(SERVER);
  const r = await page.evaluate(async () => {
    const original = await (await fetch('samples/mesh-gradient-2000x1225.jpg')).blob();
    const form = new FormData();
    form.append('file', original, 'photo.jpg');
    form.append('tags', JSON.stringify({ 'EXIF:DateTimeOriginal': '2019:06:12 14:30:00', 'EXIF:OffsetTimeOriginal': '+02:00' }));
    const written = await fetch('api/metadata/write', { method: 'POST', body: form });
    const read = async blob => (await fetch('api/metadata/read', { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: blob })).json();
    const before = await read(original);
    const after = await read(await written.blob());
    return { status: written.status, type: written.headers.get('content-type'), before: before.imageDataSha256, after: after.imageDataSha256, date: after.tags['ExifIFD:DateTimeOriginal'], offset: after.tags['ExifIFD:OffsetTimeOriginal'] };
  });
  expect(r.status).toBe(200);
  expect(r.type).toBe('image/jpeg');
  expect(r.after).toBe(r.before);
  expect(r.date).toBe('2019:06:12 14:30:00');
  expect(r.offset).toBe('+02:00');
});

// A page on another origin cannot even send this from the app's own pages
// (connect-src 'self'), so the request states a cross-site origin itself.
test('server mode: a request marked as from another site is refused', async ({ request }) => {
  const res = await request.post(`${SERVER}api/metadata/read`, { headers: { 'content-type': 'image/jpeg', 'sec-fetch-site': 'cross-site' }, data: Buffer.from([0xff, 0xd8, 0xff]) });
  expect(res.status()).toBe(403);
  expect((await res.json()).kind).toBe('cross-site');
});

test('server mode without IMMICH_URL: the tab says so and stays off', async ({ page }) => {
  await openImmichTab(page, BARE);
  await expect(page.locator('#immich-mode-note')).toContainText('no Immich server set');
  await expect(page.locator('#immich-mode-note')).toContainText('IMMICH_URL is not set');
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeDisabled();
});

test('server mode: the header policy, and no policy errors while the app loads', async ({ page }) => {
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  const res = await page.goto(SERVER);
  const csp = res.headers()['content-security-policy'];
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("connect-src 'self';");
  expect(res.headers()['x-content-type-options']).toBe('nosniff');
  await expect(page.locator('#dropzone')).toBeVisible();
  await page.locator('#sample-btn').click();
  await expect(page.locator('#queue-list > *')).toHaveCount(1);
  // Playwright's WebKit build has no OffscreenCanvas in workers and logs a
  // thumbnail error for that (see helpers/browser.js); only policy errors count.
  expect(errors.filter(e => /security policy|refused|blocked/i.test(e))).toEqual([]);
  expect((await injectInlineScript(page)).ran).toBe(false);
});

test.describe('server mode, compression', () => {

  // The worker takes its policy from the server's header, not the page's
  // meta tag, so this fails if the header lacks 'wasm-unsafe-eval'.
  test('a PNG is optimized with oxipng under the header policy @compress', async ({ page }) => {
    const errors = [];
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(SERVER);
    await page.setInputFiles('#files-input', fixturePath('viewer', 'alpha_scene.png'));
    await expect(page.locator('#queue-list > *')).toHaveCount(1);
    await waitForQueueReady(page);
    await page.click('#start-wizard-btn');
    await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
    await expect(page.locator('#png-info-group')).toBeVisible();
    expect(errors.join('\n')).not.toMatch(/PNG optimizer could not load|wasm|WebAssembly/i);
  });

  test('MozJPEG runs under the header policy @compress', async ({ page }) => {
    await page.goto(SERVER);
    const out = await compressInWorker(page, readFileSync(fixturePath('viewer', 'scene.jpg')), { encoder: 'mozjpeg' });
    expect(jpegSize(out)).toEqual({ width: 960, height: 640 });
  });
});

test('Replace videos: the panel finds the video tool and links to its page', async ({ page }) => {
  let answer = { running: false, port: 8099 };
  await page.route('**/api/video-status', r => r.fulfill({ json: answer }));
  await page.goto(SERVER);
  await page.getByRole('tab', { name: 'Replace photos' }).click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Replace videos' })).toBeFocused();
  await expect(page.locator('#source-immich')).toBeHidden();
  await expect(page.locator('#video-status')).toContainText('did not find the video tool');
  await expect(page.locator('#video-start')).toHaveAttribute('open', '');
  const link = page.getByRole('link', { name: 'Open the video page' });
  await expect(link).toHaveAttribute('href', 'http://localhost:8099/#immich');
  await expect(link).toHaveAttribute('target', '_blank');
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([]);

  answer = { running: true, port: 8099 };
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.locator('#video-status')).toHaveText('The video tool is running.');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Replace videos: browser-only mode explains it and asks no server', async ({ page }) => {
  const requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  await page.goto(STATIC);
  await page.getByRole('tab', { name: 'Replace videos' }).click();
  await expect(page.locator('#video-status')).toContainText('cannot see whether the video tool is running');
  await expect(page.getByRole('link', { name: 'Open the video page' })).toHaveAttribute('href', 'http://localhost:8081/#immich');
  expect(requests.filter(p => p.startsWith('/api/'))).toEqual(['/api/status']);
});
