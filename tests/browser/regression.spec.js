// End-to-end regression tests for the existing flow: upload, compress,
// decide, ZIP. They also cover the Phase 0 fixes in a real browser.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readZip } from '../helpers/zip.js';
import { addFilesInOrder, skipCompressTestsWithoutWorkerCanvas, waitForQueueReady } from '../helpers/browser.js';
import { exifOrientation, xmpOrientation, exifIfd0, jpegSize, hasIccProfile, pngChunks } from '../helpers/image-meta.js';

// Print page errors so a failing run shows the cause in the test log.
test.beforeEach(async ({ page }) => {
  page.on("pageerror", err => console.log("[pageerror]", err.message));
  page.on("console", msg => { if (msg.type() === "error") console.log("[console.error]", msg.text()); });
});

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const fixturePath = name => fileURLToPath(new URL(`../fixtures/phase0/${name}`, import.meta.url));

async function upload(page, names) {
  await page.goto('/');
  await page.setInputFiles('#files-input', names.map(fixturePath));
}

async function openWizard(page, count) {
  await expect(page.locator('#queue-count')).toHaveText(`${count} Photo${count > 1 ? 's' : ''}`);
  await waitForQueueReady(page);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#view-wizard')).toHaveClass(/active/);
}

async function waitForCompressedSize(page) {
  await expect(page.locator('#size-compressed')).toHaveText(/(Bytes|KB|MB) \(/, { timeout: 20_000 });
}

async function finishAndDownload(page) {
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#download-zip-btn'),
  ]);
  expect(download.suggestedFilename()).toBe('compressed-photos-archive.zip');
  return readZip(readFileSync(await download.path()));
}

test('JPEG: compressed output keeps EXIF and resets EXIF and XMP orientation', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_orient6_xmp_attr.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#complete-wizard-btn')).toBeVisible();

  const entries = await finishAndDownload(page);
  expect(entries.map(e => e.name)).toEqual(['jpeg_orient6_xmp_attr.jpg']);
  const out = entries[0].data;
  expect(out.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  expect(exifOrientation(out)).toBe(1);
  expect(xmpOrientation(out)).toBe(1);
  expect(exifIfd0(out).get(0x010f)).toBe('FixtureCam');
  // Stored 64x32 with orientation 6: the output pixels are upright, 32x64.
  expect(jpegSize(out)).toEqual({ width: 32, height: 64 });
});

test('JPEG: ICC profile survives compression', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  const [entry] = await finishAndDownload(page);
  expect(hasIccProfile(entry.data)).toBe(true);
});

test('Accept original: ZIP holds the original bytes unchanged', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_xmp_only_orient6.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-original-btn');
  const [entry] = await finishAndDownload(page);
  expect(entry.data.equals(readFileSync(fixturePath('jpeg_xmp_only_orient6.jpg')))).toBe(true);
});

test('PNG: output stays PNG and keeps gAMA and tEXt without a conflicting sRGB', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['png_rgba_gama.png']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  const [entry] = await finishAndDownload(page);
  expect(entry.name).toBe('png_rgba_gama.png');
  const types = pngChunks(entry.data).map(c => c.type);
  expect(types[0]).toBe('IHDR');
  expect(types).toContain('gAMA');
  expect(types).toContain('tEXt');
  expect(types).not.toContain('sRGB');
  expect(types).not.toContain('iCCP');
});

test('Keyboard decisions and multi-file flow reach the summary', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg', 'png_icc.png']);
  await openWizard(page, 2);
  await waitForCompressedSize(page);
  // Since V06, C does nothing until the candidate has its full score.
  await expect(page.locator('#accept-compressed-btn')).toBeEnabled({ timeout: 20_000 });
  await page.keyboard.press('c');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 2 of 2');
  await waitForCompressedSize(page);
  await page.keyboard.press('o');
  await expect(page.locator('#complete-wizard-btn')).toBeVisible();
  const entries = await finishAndDownload(page);
  expect(entries.map(e => e.name).sort()).toEqual(['jpeg_srgb_icc.jpg', 'png_icc.png']);
  await expect(page.locator('#stats-cnt-comp')).toHaveText('1');
  await expect(page.locator('#stats-cnt-orig')).toHaveText('1');
});

test('Unsupported files are skipped with an alert, including WebP renamed to .jpg', async ({ page }) => {
  const messages = [];
  page.on('dialog', async dialog => {
    messages.push(dialog.message());
    await dialog.accept();
  });
  await upload(page, ['webp_renamed.jpg', 'real.webp']);
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toContain('Skipped 2 file(s)');
  expect(messages[0]).toContain('webp_renamed.jpg');
  expect(messages[0]).toContain('real.webp');
  await expect(page.locator('#queue-box')).toBeHidden();
});

// The progress bar used to disappear half a second after the list appeared,
// which moved the buttons away from the pointer.
test('The queue does not move after it appears', async ({ page }) => {
  await page.goto('/');
  // The view fades in with a movement of its own.
  await page.evaluate(() => Promise.all(document.getElementById('view-upload').getAnimations().map(a => a.finished)));
  await page.setInputFiles('#files-input', ['jpeg_srgb_icc.jpg', 'png_icc.png'].map(fixturePath));
  // The list's own box: each new row also slides in by 10 px.
  const queue = page.locator('#queue-box');
  await expect(queue).toBeVisible();
  const before = await queue.boundingBox();
  await page.waitForTimeout(700);
  expect((await queue.boundingBox()).y).toBeCloseTo(before.y, 0);
});

test('Remove from queue and restart clear state', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg', 'png_icc.png']);
  await expect(page.locator('#queue-count')).toHaveText('2 Photos');
  await page.locator('.queue-item button').first().click();
  await expect(page.locator('#queue-count')).toHaveText('1 Photo');
  await waitForQueueReady(page);
  await page.click('#start-wizard-btn');
  await waitForCompressedSize(page);
  await page.keyboard.press('o');
  await page.click('#complete-wizard-btn');
  await page.click('#restart-btn');
  await expect(page.locator('#view-upload')).toHaveClass(/active/);
  await expect(page.locator('#queue-box')).toBeHidden();
});

test('No console errors during a normal session', { tag: '@compress' }, async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  await finishAndDownload(page);
  expect(errors).toEqual([]);
});

// F1 from the V01 audit: keys typed into a form field must not trigger the
// decision shortcuts.
test('Arrow keys on the quality slider change quality only', { tag: '@compress' }, async ({ page }) => {
  // One file per selection keeps the JPEG first; see F5 in the V01 audit.
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await expect(page.locator('#queue-count')).toHaveText('1 Photo');
  await page.setInputFiles('#files-input', fixturePath('jpeg_orient6_xmp_attr.jpg'));
  await openWizard(page, 2);
  await waitForCompressedSize(page);
  const step = await page.textContent('#wizard-step-index');
  await page.focus('#wizard-quality-slider');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#wizard-quality-slider')).toHaveValue('81');
  // makeDecision advances after 100 ms; give a wrong decision time to show.
  await page.waitForTimeout(300);
  await expect(page.locator('#wizard-step-index')).toHaveText(step);
  await expect(page.locator('#accept-original-btn')).not.toHaveClass(/selected/);
  await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
});

// F2 from the V01 audit: approving the compressed file approves those exact
// bytes. A quality change makes new bytes, so the decision must reset.
test('Going back to an undecided photo shows its result without compressing it again', { tag: '@compress' }, async ({ page }) => {
  await addFilesInOrder(page, ['jpeg_srgb_icc.jpg', 'png_icc.png', 'jpeg_orient6_xmp_attr.jpg', 'jpeg_xmp_only_orient6.jpg'].map(fixturePath));
  await openWizard(page, 4);
  const viewer = page.locator('#comparison-container');
  const accept = page.locator('#accept-compressed-btn');
  await expect(accept).toBeEnabled({ timeout: 20_000 });
  // The key holds the photo's candidate number, which grows with each encode.
  const key = await viewer.getAttribute('data-analysis-key');
  const size = await page.locator('#size-compressed').textContent();
  for (const n of [2, 3, 4]) {
    await page.click('#next-btn');
    await expect(page.locator('#wizard-step-index')).toHaveText(`Image ${n} of 4`);
    await waitForCompressedSize(page);
    await expect(accept).toBeEnabled({ timeout: 20_000 });
  }
  for (const n of [3, 2, 1]) {
    await page.click('#prev-btn');
    await expect(page.locator('#wizard-step-index')).toHaveText(`Image ${n} of 4`);
  }
  await waitForCompressedSize(page);
  await expect(accept).toBeEnabled();
  expect(await viewer.getAttribute('data-analysis-key')).toBe(key);
  expect(await page.locator('#size-compressed').textContent()).toBe(size);

  // Above the memory limit the photo is compressed again, and still works.
  await page.evaluate(async () => (await import('./js/candidate-cache.js')).setKeepBytes(0));
  for (const n of [2, 3]) {
    await page.click('#next-btn');
    await expect(page.locator('#wizard-step-index')).toHaveText(`Image ${n} of 4`);
  }
  for (const n of [2, 1]) {
    await page.click('#prev-btn');
    await expect(page.locator('#wizard-step-index')).toHaveText(`Image ${n} of 4`);
  }
  await expect(viewer).not.toHaveAttribute('data-analysis-key', key, { timeout: 20_000 });
  await expect(accept).toBeEnabled({ timeout: 20_000 });
});

test('Changing quality after Accept Compressed resets the decision', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
  await expect(page.locator('#complete-wizard-btn')).toBeVisible();

  await page.locator('#wizard-quality-slider').fill('40');
  await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
  await expect(page.locator('#complete-wizard-btn')).toBeHidden();

  // Accepting again after the new encode records the new bytes.
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
});

test('Changing quality after Accept Original keeps the decision', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-original-btn');
  await expect(page.locator('#accept-original-btn')).toHaveClass(/selected/);
  await page.locator('#wizard-quality-slider').fill('40');
  await waitForCompressedSize(page);
  await expect(page.locator('#accept-original-btn')).toHaveClass(/selected/);
  await expect(page.locator('#complete-wizard-btn')).toBeVisible();
});

// F3 from the V01 audit: all three views must sit inside the page container,
// so the summary follows the Width setting like the other views.
test('All views sit inside the page container', async ({ page }) => {
  await page.goto('/');
  const parents = await page.evaluate(() =>
    ['view-upload', 'view-wizard', 'view-summary'].map(id => document.getElementById(id).parentElement.className));
  expect(parents).toEqual(['container', 'container', 'container']);
});

// F4 from the V01 audit: the savings percentage on the summary was drawn with
// a transparent fill over an undefined gradient, so it never showed.
test('Summary shows the savings percentage in a visible colour', { tag: '@compress' }, async ({ page }) => {
  await upload(page, ['jpeg_srgb_icc.jpg']);
  await openWizard(page, 1);
  await waitForCompressedSize(page);
  await page.click('#accept-compressed-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  const pct = page.locator('#stats-percentage');
  await expect(pct).toHaveText(/^-?\d+(\.\d)?%$/);
  const fill = await pct.evaluate(el => {
    const style = getComputedStyle(el);
    return style.webkitTextFillColor || style.color;
  });
  expect(fill).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
});
