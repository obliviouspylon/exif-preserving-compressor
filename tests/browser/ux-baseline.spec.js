// V01 screenshot baseline of the current UI, before Phase 1 changes the
// viewer. Chromium only: screenshots differ between browser engines and
// operating systems, and one engine is enough to catch layout regressions.
//
// Update the stored images only when a UI change is intended:
//   node scripts/local-env.mjs npx playwright test ux-baseline --update-snapshots
import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const fixture = name => fileURLToPath(new URL(`../fixtures/viewer/${name}`, import.meta.url));

// Compressed pixels come from the browser's own encoder, so allow a small
// difference between Chromium builds.
// Full-page screenshots do not depend on where the page is scrolled.
const shot = { animations: 'disabled', maxDiffPixelRatio: 0.01, fullPage: true };

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Screenshot baseline runs in Chromium only');
  // Google Fonts load from a CDN. Blocking them gives the same fallback font
  // on every run, with or without network access.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, route => route.abort());
});

// The app reads the files of one selection concurrently and queues each file
// when its metadata is ready, so the queue order varies between runs. Adding
// the files one selection at a time fixes the order.
async function addFiles(page, names) {
  await page.goto('/');
  for (const [i, name] of names.entries()) {
    await page.setInputFiles('#files-input', fixture(name));
    await expect(page.locator('#queue-count')).toHaveText(`${i + 1} Photo${i > 0 ? 's' : ''}`);
  }
}

async function openWizard(page, names) {
  await addFiles(page, names);
  // The upload progress bar hides 500 ms after the queue appears and moves the
  // Start button. Wait for it so the click lands on the button.
  await expect(page.locator('#upload-progress-container')).toBeHidden();
  await page.click('#start-wizard-btn');
  await expect(page.locator('#size-compressed')).toHaveText(/(Bytes|KB|MB) \(/, { timeout: 20_000 });
  // Since V06 the score line and Accept Compressed change until scoring ends.
  await waitForScore(page);
  // The hotkey drawer opens 50 ms after the wizard appears. Close it so it
  // does not cover the viewer, except in the test that records it.
  await expect(page.locator('#hotkeys-drawer')).toHaveClass(/open/);
}

async function waitForScore(page) {
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
}

async function closeHotkeys(page) {
  await page.click('#wizard-file-name');
  await expect(page.locator('#hotkeys-drawer')).not.toHaveClass(/open/);
}

test('upload view, empty', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveScreenshot('upload-empty.png', shot);
});

test('upload view with a queue', async ({ page }) => {
  await addFiles(page, ['scene.jpg', 'alpha_scene.png']);
  await expect(page.locator('#upload-progress-container')).toBeHidden();
  await expect(page).toHaveScreenshot('upload-queue.png', shot);
});

test('wizard, JPEG, sidebar layout, hotkey drawer open', async ({ page }) => {
  await openWizard(page, ['scene.jpg', 'alpha_scene.png']);
  await expect(page).toHaveScreenshot('wizard-jpeg-hotkeys.png', shot);
});

test('wizard, JPEG, sidebar layout', async ({ page }) => {
  await openWizard(page, ['scene.jpg', 'alpha_scene.png']);
  await closeHotkeys(page);
  await expect(page).toHaveScreenshot('wizard-jpeg-sidebar.png', shot);
});

test('wizard, JPEG, zoomed in three steps', async ({ page }) => {
  await openWizard(page, ['scene.jpg']);
  await closeHotkeys(page);
  for (let i = 0; i < 3; i++) await page.click('#zoom-in-btn');
  // Three steps of 1.25 from the fitted size. Since V02 the label shows
  // native pixels, so the test reads the relative zoom instead.
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-rel', '1.953125');
  await expect(page).toHaveScreenshot('wizard-jpeg-zoom-195.png', shot);
});

test('wizard, JPEG, filmstrip layout, wide width', async ({ page }) => {
  await openWizard(page, ['scene.jpg', 'alpha_scene.png']);
  await closeHotkeys(page);
  await page.click('#layout-toggle-btn');
  await page.click('#width-toggle-btn');
  await expect(page.locator('#width-toggle-text')).toHaveText('Width: Wide');
  // The width change animates for 0.35 s.
  await page.waitForTimeout(400);
  await expect(page).toHaveScreenshot('wizard-jpeg-filmstrip-wide.png', shot);
});

test('wizard, JPEG, slider mode', async ({ page }) => {
  await openWizard(page, ['scene.jpg']);
  await closeHotkeys(page);
  await page.click('#comparison-mode-group [data-mode="slider"]');
  await expect(page.locator('#slider-tools')).toBeVisible();
  await expect(page).toHaveScreenshot('wizard-jpeg-slider.png', shot);
});

test('wizard, PNG with transparency, slider mode', async ({ page }) => {
  await openWizard(page, ['alpha_scene.png']);
  await closeHotkeys(page);
  await page.click('#comparison-mode-group [data-mode="slider"]');
  await expect(page.locator('#slider-tools')).toBeVisible();
  await expect(page).toHaveScreenshot('wizard-png-alpha-slider.png', shot);
});

test('wizard, JPEG, difference mode', async ({ page }) => {
  await openWizard(page, ['scene.jpg']);
  await closeHotkeys(page);
  await page.click('#comparison-mode-group [data-mode="difference"]');
  await expect(page.locator('#viewport-single')).toHaveAttribute('data-diff-key', /\d+:\d+/);
  await expect(page.locator('#diff-legend')).toBeVisible();
  await expect(page).toHaveScreenshot('wizard-jpeg-difference.png', shot);
});

test('wizard, PNG with transparency', async ({ page }) => {
  await openWizard(page, ['alpha_scene.png']);
  await closeHotkeys(page);
  await expect(page).toHaveScreenshot('wizard-png-alpha.png', shot);
});

test('wizard, narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWizard(page, ['scene.jpg']);
  await closeHotkeys(page);
  await expect(page).toHaveScreenshot('wizard-narrow.png', shot);
});

test('summary view', async ({ page }) => {
  await openWizard(page, ['scene.jpg', 'alpha_scene.png']);
  await closeHotkeys(page);
  await page.click('#accept-compressed-btn');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 2 of 2');
  await expect(page.locator('#size-compressed')).toHaveText(/(Bytes|KB|MB) \(/, { timeout: 20_000 });
  await waitForScore(page);
  await page.click('#accept-original-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  await expect(page).toHaveScreenshot('summary.png', shot);
});
