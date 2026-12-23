// V08 accessibility checks. axe-core scans each view for WCAG 2.1 A and AA
// problems it can detect: names, roles, contrast, labels. The tests after the
// scans cover what axe cannot: keyboard reach, visible focus and reduced motion.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');
const alpha = fixturePath('viewer', 'alpha_scene.png');

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

async function scan(page, label) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const problems = result.violations.map(v =>
    `${label}: ${v.id} (${v.impact}) ${v.help}\n` +
    v.nodes.slice(0, 5).map(n => `    ${n.target.join(' ')}  ${n.failureSummary.split('\n')[1] || ''}`).join('\n'));
  return problems;
}

async function openWizard(page) {
  await addFilesInOrder(page, [scene, alpha]);
  await expect(page.locator('#upload-progress-container')).toBeHidden();
  await page.click('#start-wizard-btn');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
}

test('axe finds no WCAG A or AA problems in any view @compress', async ({ page }) => {
  test.setTimeout(90_000);
  const problems = [];
  await page.goto('/');
  problems.push(...await scan(page, 'upload, empty'));

  await openWizard(page);
  await page.click('#hotkeys-toggle');
  await expect(page.locator('#hotkeys-drawer')).toBeVisible();
  problems.push(...await scan(page, 'wizard, side by side, hotkeys open'));
  await page.click('#wizard-file-name');
  await page.click('#comparison-mode-group [data-mode="slider"]');
  problems.push(...await scan(page, 'wizard, slider'));
  await page.click('#comparison-mode-group [data-mode="difference"]');
  problems.push(...await scan(page, 'wizard, difference'));

  await page.click('#accept-compressed-btn');
  // Wait for the move to image 2, or the next check can still see image 1.
  await expect(page.locator('#wizard-file-name')).toHaveText('alpha_scene.png');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await page.click('#accept-original-btn');
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  problems.push(...await scan(page, 'summary'));

  expect(problems, problems.join('\n')).toEqual([]);
});

test('Enter on a focused button activates that button, not the Enter hotkey @compress', async ({ page }) => {
  await openWizard(page);
  await page.click('#wizard-file-name');
  // scene.jpg compresses smaller, so the Enter hotkey would accept the
  // compressed file. The focused button must win.
  await page.focus('#accept-original-btn');
  await page.keyboard.press('Enter');
  await expect(page.locator('.filmstrip-item[aria-label^="scene.jpg"]')).toHaveAttribute('aria-label', /original accepted/);
});

test('Filmstrip thumbnails are buttons the keyboard can open @compress', async ({ page }) => {
  await openWizard(page);
  await page.click('#wizard-file-name');
  const second = page.locator('.filmstrip-item[aria-label^="alpha_scene.png"]');
  await expect(second).toHaveAttribute('aria-label', 'alpha_scene.png, photo 2 of 2');
  await second.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#wizard-file-name')).toHaveText('alpha_scene.png');
  await expect(second).toHaveAttribute('aria-current', 'true');
});

test('Keyboard focus is visible on every control in the wizard @compress', async ({ page }) => {
  test.setTimeout(60_000); // Firefox needs over 30 s in a full run.
  await openWizard(page);
  await page.click('#wizard-file-name');
  const missing = [];
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const cs = getComputedStyle(el);
      const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
      return { id: el.id || el.className || el.tagName, visible: outline || cs.boxShadow !== 'none' };
    });
    if (info && !info.visible) missing.push(info.id);
  }
  expect([...new Set(missing)]).toEqual([]);
});

test('Reduced motion turns off transitions and smooth scrolling', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const durations = await page.evaluate(() => {
    const btn = document.querySelector('#sample-btn');
    return { transition: getComputedStyle(btn).transitionDuration, scroll: getComputedStyle(document.querySelector('.filmstrip') || document.documentElement).scrollBehavior };
  });
  expect(durations.transition.split(',').every(d => parseFloat(d) <= 0.0001)).toBe(true);
  expect(durations.scroll).toBe('auto');
});

// Phase 3: the Immich connection form, the connected panel, the gallery and
// its details drawer, through the photo server in front of the mock (S02),
// and the browser-only notice.
test('axe finds no WCAG A or AA problems in the Immich connection and gallery', async ({ page }) => {
  // Six axe scans over two page loads take about 41 s in WebKit alone, and
  // over 60 s beside other tests on a busy computer.
  test.setTimeout(120_000);
  const problems = [];
  await page.goto('http://127.0.0.1:4173/');
  await page.getByRole('tab', { name: 'Immich library' }).click();
  await expect(page.locator('#immich-mode-note')).toContainText('browser-only mode');
  problems.push(...await scan(page, 'Immich tab, browser-only mode'));
  await page.goto('http://127.0.0.1:4176/');
  await page.getByRole('tab', { name: 'Immich library' }).click();
  await expect(page.getByRole('button', { name: 'Test and connect' })).toBeEnabled();
  problems.push(...await scan(page, 'Immich connection form'));
  await page.locator('#immich-api-key').fill('wrong-key');
  await page.getByRole('button', { name: 'Test and connect' }).click();
  await expect(page.locator('#immich-connect-result')).toContainText('API key not accepted');
  problems.push(...await scan(page, 'Immich connection error'));
  await page.locator('#immich-api-key').fill('test-read-key');
  await page.getByRole('button', { name: 'Test and connect' }).click();
  await expect(page.locator('#immich-connected')).toBeVisible();
  problems.push(...await scan(page, 'Immich connected'));
  await page.getByRole('button', { name: 'Open library' }).click();
  await expect(page.locator('#gallery-status')).toContainText('loaded');
  await page.locator('#gallery-grid .gallery-card input[type=checkbox]').first().check();
  problems.push(...await scan(page, 'gallery'));
  await page.getByRole('button', { name: /^Details: scene\.jpg / }).click();
  await expect(page.locator('#gallery-details')).toContainText('Harbour at dusk');
  problems.push(...await scan(page, 'gallery, details'));
  expect(problems, problems.join('\n')).toEqual([]);
});
