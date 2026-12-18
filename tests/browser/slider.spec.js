// V03: before/after slider in the single viewport.
//
// slider.js writes the split on #viewport-single as data-split (0 to 100)
// and as the --split CSS variable. Most tests need only the original image,
// so they also run in WebKit.
import { test, expect } from '@playwright/test';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const pane = page => page.locator('#viewport-single');
const range = page => page.locator('#split-range');
const divider = page => page.locator('#viewport-single .split-divider');
const candidateLayer = page => page.locator('#viewport-single .layer-candidate');

async function openSlider(page, paths) {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#view-wizard')).toHaveClass(/active/);
  await expect(page.locator('#hotkeys-drawer')).toHaveClass(/open/);
  await page.click('#wizard-file-name');
  await page.click('#comparison-mode-group [data-mode="slider"]');
  await expect(divider(page)).toBeVisible();
  await expect.poll(() => page.locator('#comparison-container').getAttribute('data-center-x').then(Number)).toBeGreaterThan(0);
}

const view = page => page.evaluate(() => {
  const d = document.getElementById('comparison-container').dataset;
  return { rel: d.rel, cx: d.centerX, cy: d.centerY };
});

test('Defaults to 50% with an accessible range control', async ({ page }) => {
  await openSlider(page, [scene]);
  await expect(pane(page)).toHaveAttribute('data-split', '50');
  await expect(range(page)).toHaveAttribute('aria-label', 'Original image reveal');
  await expect(range(page)).toHaveValue('50');
  await expect(page.locator('#split-value')).toHaveText('50%');
  await expect(page.locator('#slider-tools')).toBeVisible();
  // The tools belong to the slider only.
  await page.click('#comparison-mode-group [data-mode="side"]');
  await expect(page.locator('#slider-tools')).toBeHidden();
});

test('Dragging the divider moves the split, not the image', async ({ page }) => {
  await openSlider(page, [scene]);
  const before = await view(page);
  const box = await pane(page).boundingBox();
  const grip = await page.locator('#viewport-single .split-grip').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25, grip.y + 40, { steps: 5 });
  await page.mouse.up();
  const split = Number(await pane(page).getAttribute('data-split'));
  expect(split).toBeGreaterThan(23);
  expect(split).toBeLessThan(27);
  expect(await view(page)).toEqual(before);
  // Dragging past the edges clamps to 0 and 100.
  const g2 = await page.locator('#viewport-single .split-grip').boundingBox();
  await page.mouse.move(g2.x + g2.width / 2, g2.y + g2.height / 2);
  await page.mouse.down();
  // Past the pane but inside the window: Firefox reports a pointer outside
  // the window differently.
  await page.mouse.move(box.x + box.width + 40, g2.y, { steps: 3 });
  await page.mouse.up();
  await expect(pane(page)).toHaveAttribute('data-split', '100');
});

test('Dragging elsewhere in the pane still pans', async ({ page }) => {
  await openSlider(page, [scene]);
  await page.click('#zoom-val'); // 100%, so there is room to pan
  await expect(page.locator('#zoom-val')).toHaveText('100%');
  const before = await view(page);
  const box = await pane(page).boundingBox();
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.2 + 80, box.y + box.height * 0.3 + 40, { steps: 4 });
  await page.mouse.up();
  const after = await view(page);
  expect(after.cx).not.toBe(before.cx);
  await expect(pane(page)).toHaveAttribute('data-split', '50');
});

test('Keyboard: arrows, Home and End; no decision shortcut fires', async ({ page }) => {
  await openSlider(page, [scene]);
  await range(page).focus();
  await page.keyboard.press('End');
  await expect(pane(page)).toHaveAttribute('data-split', '100');
  await page.keyboard.press('ArrowLeft');
  await expect(pane(page)).toHaveAttribute('data-split', '99');
  await page.keyboard.press('Home');
  await expect(pane(page)).toHaveAttribute('data-split', '0');
  await expect(range(page)).toHaveAttribute('aria-valuetext', '0% original');
  // ArrowLeft would otherwise accept the original (V01 audit F1).
  await expect(page.locator('#accept-original-btn')).not.toHaveClass(/selected/);
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 1 of 1');
});

test('0% shows all candidate, 100% all original; Center returns to 50%', async ({ page }) => {
  await openSlider(page, [scene]);
  const clip = () => candidateLayer(page).evaluate(el => getComputedStyle(el).clipPath);
  await range(page).fill('0');
  await expect.poll(clip).toMatch(/inset\(0(px)? 0(px)? 0(px)? 0(px|%)?\)|inset\(0px\)/);
  await range(page).fill('100');
  await expect.poll(clip).toContain('100%');
  await page.click('#split-center-btn');
  await expect(pane(page)).toHaveAttribute('data-split', '50');
  await expect.poll(clip).toContain('50%');
});

test('The split is remembered after a reload', async ({ page }) => {
  await openSlider(page, [scene]);
  await range(page).fill('30');
  await expect(pane(page)).toHaveAttribute('data-split', '30');
  await page.reload();
  await expect(pane(page)).toHaveAttribute('data-split', '30');
});

test('Transparent PNG: the candidate layer has its own opaque background', async ({ page }) => {
  await openSlider(page, [alpha]);
  const bg = await candidateLayer(page).evaluate(el => {
    const cs = getComputedStyle(el);
    return { image: cs.backgroundImage, color: cs.backgroundColor };
  });
  // The checkerboard is drawn as a background image over a solid colour.
  expect(bg.image).not.toBe('none');
});

test('Grip is a 44 px touch target on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSlider(page, [scene]);
  const grip = await page.locator('#viewport-single .split-grip').boundingBox();
  expect(grip.width).toBeGreaterThanOrEqual(44);
  expect(grip.height).toBeGreaterThanOrEqual(44);
});

test('Moving the divider never starts an encode @compress', async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.__compressRequests = 0;
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (msg && msg.action === 'compress') window.__compressRequests++;
      return post.call(this, msg, ...rest);
    };
  });
  await openSlider(page, [scene]);
  await expect(page.locator('#size-compressed')).toHaveText(/(KB|MB) \(/, { timeout: 20_000 });
  const before = await page.evaluate(() => window.__compressRequests);
  const key = await page.locator('#comparison-container').getAttribute('data-analysis-key');
  for (const v of ['10', '90', '50']) await range(page).fill(v);
  await page.click('#split-center-btn');
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => window.__compressRequests)).toBe(before);
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-key', key);
});
