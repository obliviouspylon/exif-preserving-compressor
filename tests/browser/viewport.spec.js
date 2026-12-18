// V02: shared viewport and comparison mode selector.
//
// The viewport state is read from data attributes that viewport.js writes on
// #comparison-container: data-mode, data-scale (screen pixels per image
// pixel), data-rel (zoom relative to the fitted size) and data-center-x and
// data-center-y (image pixel at the middle of each pane).
//
// Most tests need only the original image, so they also run in WebKit. Tests
// that need a compressed candidate carry the @compress tag.
import { test, expect } from '@playwright/test';
import {
  fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder,
} from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const container = page => page.locator('#comparison-container');

async function openWizard(page, paths, { needCandidate = false } = {}) {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#view-wizard')).toHaveClass(/active/);
  // The viewport is ready once the original has loaded and been measured.
  await expect.poll(() => readView(page).then(v => v.centerX)).toBeGreaterThan(0);
  if (needCandidate) {
    await expect(page.locator('#size-compressed')).toHaveText(/(Bytes|KB|MB) \(/, { timeout: 20_000 });
  }
  // The hotkey drawer opens 50 ms after the wizard appears; close it.
  await expect(page.locator('#hotkeys-drawer')).toHaveClass(/open/);
  await page.click('#wizard-file-name');
  await expect(page.locator('#hotkeys-drawer')).not.toHaveClass(/open/);
}

async function readView(page) {
  return page.evaluate(() => {
    const d = document.getElementById('comparison-container').dataset;
    return {
      mode: d.mode,
      scale: Number(d.scale),
      rel: Number(d.rel),
      centerX: Number(d.centerX),
      centerY: Number(d.centerY),
    };
  });
}

// Wait for the next animation frame, after which a render has happened.
const nextFrame = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

// Fitted scale for the 960 x 640 scene in the first visible pane, as defined
// in viewport.js: 90% of the pane, never above 1.
async function expectedFit(page, imageW = 960, imageH = 640) {
  return page.evaluate(([w, h]) => {
    const pane = [...document.querySelectorAll('#comparison-container .viewport')]
      .find(p => p.offsetParent !== null);
    return Math.min(1, (pane.clientWidth * 0.9) / w, (pane.clientHeight * 0.9) / h);
  }, [imageW, imageH]);
}

async function paneCentre(page, selector) {
  const box = await page.locator(selector).boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('Side by side is the default and the image starts fitted and centred', async ({ page }) => {
  await openWizard(page, [scene]);
  const v = await readView(page);
  expect(v.mode).toBe('side');
  expect(v.rel).toBe(1);
  expect(v.centerX).toBe(480);
  expect(v.centerY).toBe(320);
  const fit = await expectedFit(page);
  expect(v.scale).toBeCloseTo(fit, 5);
  await expect(page.locator('#zoom-val')).toHaveText(`${Math.round(fit * 100)}%`);
  await expect(page.locator('#comparison-mode-group [data-mode="side"]')).toHaveAttribute('aria-pressed', 'true');
});

test('The zoom level button shows one image pixel per screen pixel', async ({ page }) => {
  await openWizard(page, [scene]);
  await page.click('#zoom-val');
  await expect(page.locator('#zoom-val')).toHaveText('100%');
  const v = await readView(page);
  expect(v.scale).toBeCloseTo(1, 6);
  // The rendered image is 960 CSS pixels wide.
  const width = await page.locator('#img-original').evaluate(el => el.getBoundingClientRect().width);
  expect(width).toBeCloseTo(960, 0);
});

test('Fit and double-click return to the fitted, centred view', async ({ page }) => {
  await openWizard(page, [scene]);
  await page.click('#zoom-in-btn');
  await page.click('#zoom-in-btn');
  await expect(container(page)).toHaveAttribute('data-rel', '1.562500');
  await page.click('#zoom-fit-btn');
  await expect(container(page)).toHaveAttribute('data-rel', '1.000000');

  await page.click('#zoom-in-btn');
  const c = await paneCentre(page, '#viewport-left');
  await page.mouse.dblclick(c.x, c.y);
  await expect(container(page)).toHaveAttribute('data-rel', '1.000000');
  await expect(container(page)).toHaveAttribute('data-center-x', '480.000');
});

test('Dragging pans by the drag distance in image pixels', async ({ page }) => {
  await openWizard(page, [scene]);
  for (let i = 0; i < 3; i++) await page.click('#zoom-in-btn');
  await nextFrame(page);
  const before = await readView(page);
  const c = await paneCentre(page, '#viewport-right');
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x - 120, c.y - 60, { steps: 4 });
  await page.mouse.up();
  await nextFrame(page);
  const after = await readView(page);
  expect(after.centerX - before.centerX).toBeCloseTo(120 / before.scale, 2);
  expect(after.centerY - before.centerY).toBeCloseTo(60 / before.scale, 2);
  expect(after.rel).toBe(before.rel);
});

test('Wheel zoom keeps the image point under the pointer in place', async ({ page }) => {
  await openWizard(page, [scene]);
  await page.click('#zoom-in-btn');
  await nextFrame(page);
  // Pane centre inside its border, where viewport.js places the image.
  const pane = await page.locator('#viewport-left').evaluate(el => {
    const r = el.getBoundingClientRect();
    return { cx: r.left + el.clientLeft + el.clientWidth / 2, cy: r.top + el.clientTop + el.clientHeight / 2,
      w: el.clientWidth, h: el.clientHeight };
  });
  // Mouse events report whole pixels, so use a whole-pixel pointer position.
  const pointer = { x: Math.round(pane.cx - pane.w * 0.2), y: Math.round(pane.cy - pane.h * 0.1) };
  const imagePointAt = v => ({
    x: v.centerX + (pointer.x - pane.cx) / v.scale,
    y: v.centerY + (pointer.y - pane.cy) / v.scale,
  });
  const before = await readView(page);
  await page.mouse.move(pointer.x, pointer.y);
  await page.mouse.wheel(0, -100);
  await expect.poll(() => readView(page).then(v => v.rel)).toBeGreaterThan(before.rel);
  const after = await readView(page);
  const p0 = imagePointAt(before);
  const p1 = imagePointAt(after);
  expect(p1.x).toBeCloseTo(p0.x, 1);
  expect(p1.y).toBeCloseTo(p0.y, 1);
});

test('Switching mode keeps the zoom relative to fit and the focal point', async ({ page }) => {
  await openWizard(page, [scene]);
  for (let i = 0; i < 3; i++) await page.click('#zoom-in-btn');
  const c = await paneCentre(page, '#viewport-left');
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x + 80, c.y + 40, { steps: 4 });
  await page.mouse.up();
  await nextFrame(page);
  const side = await readView(page);

  for (const mode of ['slider', 'difference', 'side']) {
    await page.click(`#comparison-mode-group [data-mode="${mode}"]`);
    await expect(container(page)).toHaveAttribute('data-mode', mode);
    await nextFrame(page);
    const v = await readView(page);
    expect(v.rel).toBe(side.rel);
    expect(v.centerX).toBeCloseTo(side.centerX, 3);
    expect(v.centerY).toBeCloseTo(side.centerY, 3);
    // The native scale follows the pane's fitted size.
    expect(v.scale).toBeCloseTo(side.rel * await expectedFit(page), 5);
    await expect(page.locator(`#comparison-mode-group [data-mode="${mode}"]`)).toHaveAttribute('aria-pressed', 'true');
  }
});

test('Window resize and layout toggles keep the focal point', async ({ page }) => {
  await openWizard(page, [scene]);
  for (let i = 0; i < 2; i++) await page.click('#zoom-in-btn');
  const c = await paneCentre(page, '#viewport-left');
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x - 50, c.y + 30, { steps: 3 });
  await page.mouse.up();
  await nextFrame(page);
  const start = await readView(page);

  await page.setViewportSize({ width: 1100, height: 800 });
  await page.click('#layout-toggle-btn');
  await page.click('#width-toggle-btn');
  await page.waitForTimeout(400); // width transition is 0.35 s
  await nextFrame(page);
  const v = await readView(page);
  expect(v.rel).toBe(start.rel);
  expect(v.centerX).toBeCloseTo(start.centerX, 3);
  expect(v.centerY).toBeCloseTo(start.centerY, 3);
  expect(v.scale).toBeCloseTo(start.rel * await expectedFit(page), 5);
});

test('Moving to another image starts that image fitted', async ({ page }) => {
  await openWizard(page, [scene, alpha]);
  for (let i = 0; i < 3; i++) await page.click('#zoom-in-btn');
  await expect(container(page)).toHaveAttribute('data-rel', '1.953125');
  await page.click('#next-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('alpha_scene.png');
  await expect(container(page)).toHaveAttribute('data-rel', '1.000000');
  await expect(container(page)).toHaveAttribute('data-center-x', '240.000');
  await expect(container(page)).toHaveAttribute('data-center-y', '160.000');
});

test('The chosen mode is remembered after a reload', async ({ page }) => {
  await openWizard(page, [scene]);
  await page.click('#comparison-mode-group [data-mode="slider"]');
  await page.reload();
  await expect(container(page)).toHaveAttribute('data-mode', 'slider');
  await expect(page.locator('#comparison-mode-group [data-mode="slider"]')).toHaveAttribute('aria-pressed', 'true');
});

test('Single-pane modes move the badges and show their own tools', async ({ page }) => {
  await openWizard(page, [scene]);
  const notice = page.locator('#comparison-mode-notice');
  await expect(notice).toBeHidden();

  await page.click('#comparison-mode-group [data-mode="slider"]');
  // Since V03 the slider is complete, so it has no notice.
  await expect(notice).toBeHidden();
  await expect(page.locator('#viewport-single .split-divider')).toBeVisible();
  await expect(page.locator('#viewport-left')).toBeHidden();
  // Both size badges move into the single pane.
  await expect(page.locator('#viewport-single #size-original')).toBeVisible();
  await expect(page.locator('#viewport-single #size-compressed')).toBeVisible();

  await page.click('#comparison-mode-group [data-mode="difference"]');
  await expect(page.locator('#single-candidate-label')).toHaveText('Absolute RGB difference | 8×');
  await expect(page.locator('#difference-tools')).toBeVisible();
  await expect(page.locator('#slider-tools')).toBeHidden();
  await expect(page.locator('#viewport-single .layer-original')).toBeHidden();
  await expect(page.locator('#viewport-single .split-divider')).toBeHidden();

  await page.click('#comparison-mode-group [data-mode="side"]');
  await expect(notice).toBeHidden();
  await expect(page.locator('#viewport-left #size-original')).toBeVisible();
  await expect(page.locator('#viewport-right #size-compressed')).toBeVisible();
});

test('Mode, zoom and pan never start an encode or change the decision', { tag: '@compress' }, async ({ page }) => {
  // Count compress requests sent to the worker.
  await page.addInitScript(() => {
    window.__compressRequests = 0;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (msg && msg.action === 'compress') window.__compressRequests++;
      return post.call(this, msg, ...rest);
    };
  });
  await openWizard(page, [scene], { needCandidate: true });
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
  const size = await page.textContent('#size-compressed');
  const sentBefore = await page.evaluate(() => window.__compressRequests);

  for (const mode of ['slider', 'difference', 'side', 'slider']) {
    await page.click(`#comparison-mode-group [data-mode="${mode}"]`);
    await page.click('#zoom-in-btn');
  }
  await page.click('#zoom-val');
  await page.click('#zoom-fit-btn');
  await page.waitForTimeout(500);

  expect(await page.evaluate(() => window.__compressRequests)).toBe(sentBefore);
  await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
  await expect(page.locator('#size-compressed')).toHaveText(size);
});
