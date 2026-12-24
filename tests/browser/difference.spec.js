// V05: difference map in the single viewport.
//
// difference-view.js writes on #viewport-single: data-diff-key (the
// candidate the map belongs to) and data-diff-gain. The map pixels are read
// back from #diff-canvas.
import { test, expect } from '@playwright/test';
import { fixturePath, addFilesInOrder } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(({ page }) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
});

const pane = page => page.locator('#viewport-single');
const container = page => page.locator('#comparison-container');

async function openDifference(page, paths) {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  await page.click('#comparison-mode-group [data-mode="difference"]');
  await expect(pane(page)).toHaveAttribute('data-diff-key', /^\d+:\d+$/, { timeout: 20_000 });
  // The map is drawn once the size of the original is known.
  await expect(pane(page)).toHaveAttribute('data-diff-tiles', /\d/);
}

// Large photos: only the tiles in view are drawn, and moving the view adds the
// missing ones. The map drawn whole at the same gain is the reference.
test('zoomed in, a gain change draws only what is in view, and panning fills in the rest @compress', async ({ page }) => {
  await openDifference(page, ['static/samples/mesh-gradient-2000x1225.jpg']);
  await expect(pane(page)).toHaveAttribute('data-diff-tiles', '12/12');
  await page.evaluate(() => {
    const c = document.getElementById('diff-canvas');
    const box = document.getElementById('comparison-container');
    const whole = () => new Uint32Array(c.getContext('2d').getImageData(0, 0, c.width, c.height).data.buffer);
    window.keepMap = () => { window.reference = whole(); };
    // How many of the pixels in view differ from the reference.
    window.wrongInView = () => {
      const { scale, centerX, centerY } = box.dataset;
      const p = document.getElementById('viewport-single');
      const [w, h] = [p.clientWidth / 2 / scale, p.clientHeight / 2 / scale];
      const now = whole();
      let wrong = 0;
      for (let y = Math.max(0, Math.floor(centerY - h)); y < Math.min(c.height, centerY - -h); y++) {
        for (let x = Math.max(0, Math.floor(centerX - w)); x < Math.min(c.width, centerX - -w); x++) if (now[y * c.width + x] !== window.reference[y * c.width + x]) wrong++;
      }
      return wrong;
    };
    window.wrongAnywhere = () => whole().reduce((n, v, i) => n + (v !== window.reference[i]), 0);
  });
  await page.click('#gain-group [data-gain="32"]');
  await page.evaluate(() => window.keepMap());
  await page.click('#gain-group [data-gain="1"]');
  expect(await page.evaluate(() => window.wrongAnywhere())).toBeGreaterThan(1000);

  await page.click('#zoom-val');
  await expect(page.locator('#zoom-val')).toHaveText('100%');
  for (let i = 0; i < 5; i++) await page.click('#zoom-in-btn');
  await expect(page.locator('#zoom-val')).toHaveText('305%');
  await page.click('#gain-group [data-gain="32"]');
  const [count, total] = (await pane(page).getAttribute('data-diff-tiles')).split('/').map(Number);
  expect(total).toBe(12);
  expect(count).toBeLessThanOrEqual(4);
  expect(await page.evaluate(() => window.wrongInView())).toBe(0);
  expect(await page.evaluate(() => window.wrongAnywhere())).toBeGreaterThan(0);

  const box = await pane(page).boundingBox();
  const before = Number(await container(page).getAttribute('data-center-x'));
  for (let i = 0; i < 3; i++) {
    await page.mouse.move(box.x + 100, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 100, box.y + box.height / 2);
    await page.mouse.up();
  }
  await expect.poll(() => container(page).getAttribute('data-center-x').then(Number)).toBeLessThan(before - 300);
  expect(await page.evaluate(() => window.wrongInView())).toBe(0);
  await page.click('#zoom-fit-btn');
  await expect.poll(() => page.evaluate(() => window.wrongAnywhere())).toBe(0);
});

// Grey values of the drawn map: [min, max, count of non-zero].
const mapSummary = page => page.evaluate(() => {
  const c = document.getElementById('diff-canvas');
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let min = 255, max = 0, nonZero = 0, notGrey = 0;
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i];
    if (v < min) min = v;
    if (v > max) max = v;
    if (v) nonZero++;
    if (d[i + 1] !== v || d[i + 2] !== v || d[i + 3] !== 255) notGrey++;
  }
  return { width: c.width, height: c.height, min, max, nonZero, notGrey };
});

test('JPEG candidate: grey map at full size with its legend; gain changes only the display: no encode, same candidate and score @compress', async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.__messages = { compress: 0, analyze: 0 };
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (msg && msg.action === 'compress') window.__messages.compress++;
      if (msg && msg.type === 'analyze') window.__messages.analyze++;
      return post.call(this, msg, ...rest);
    };
  });
  await openDifference(page, [scene]);
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
  const before = await page.evaluate(() => ({ ...window.__messages }));
  const score = await page.locator('#analysis-score').textContent();
  const at8 = await mapSummary(page);
  expect([at8.width, at8.height]).toEqual([960, 640]);
  expect(at8.notGrey).toBe(0);
  expect(at8.max).toBeGreaterThan(0);
  await expect(page.locator('#single-candidate-label')).toHaveText('Absolute RGB difference | 8×');
  await expect(page.locator('#diff-legend')).toBeVisible();
  await expect(page.locator('#diff-legend-text')).toHaveText('Black: no difference. White: raw difference of 32 or more at 8×.');
  await expect(page.locator('#comparison-mode-notice')).toBeHidden();
  await expect(page.locator('#gain-group [data-gain="8"]')).toHaveAttribute('aria-pressed', 'true');

  await page.click('#gain-group [data-gain="1"]');
  await expect(pane(page)).toHaveAttribute('data-diff-gain', '1');
  const at1 = await mapSummary(page);
  await page.click('#gain-group [data-gain="32"]');
  await expect(page.locator('#single-candidate-label')).toHaveText('Absolute RGB difference | 32×');
  const at32 = await mapSummary(page);

  // Higher gain, brighter map; 1× is the raw value.
  expect(at1.max).toBeLessThan(at8.max);
  expect(at32.max).toBeGreaterThanOrEqual(at8.max);
  expect(at1.nonZero).toBe(at8.nonZero);
  expect(await page.evaluate(() => ({ ...window.__messages }))).toEqual(before);
  await expect(page.locator('#analysis-score')).toHaveText(score);

  // The gain is remembered.
  await page.reload();
  await expect(page.locator('#gain-group [data-gain="32"]')).toHaveAttribute('aria-pressed', 'true');
});

test('Transparent PNG, lossless candidate: all-black map at 32× @compress', async ({ page }) => {
  await openDifference(page, [alpha]);
  await page.click('#gain-group [data-gain="32"]');
  await expect(pane(page)).toHaveAttribute('data-diff-gain', '32');
  const m = await mapSummary(page);
  expect([m.width, m.height]).toEqual([480, 320]);
  expect(m.max).toBe(0);
  expect(m.notGrey).toBe(0);
});

test('Original toggle and shared zoom; a quality change keeps the old map with a label, then replaces it @compress', async ({ page }) => {
  await openDifference(page, [scene]);
  // The viewport needs the measured original before 100% means anything.
  await expect.poll(() => container(page).getAttribute('data-center-x').then(Number)).toBeGreaterThan(0);
  await page.click('#zoom-val');
  await expect(page.locator('#zoom-val')).toHaveText('100%');
  const rel = await container(page).getAttribute('data-rel');
  await expect(page.locator('#diff-canvas')).toHaveClass(/pixelated/);
  await page.click('#diff-show-original');
  await expect(page.locator('#diff-show-original')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#viewport-single .layer-original')).toBeVisible();
  await expect(page.locator('#diff-canvas')).toBeHidden();
  await page.click('#diff-show-original');
  await expect(page.locator('#diff-canvas')).toBeVisible();
  await expect(container(page)).toHaveAttribute('data-rel', rel);
  await page.click('#zoom-fit-btn');
  await expect(page.locator('#diff-canvas')).not.toHaveClass(/pixelated/);

  const firstKey = await pane(page).getAttribute('data-diff-key');
  const first = await mapSummary(page);
  await page.locator('#wizard-quality-slider').fill('20');
  await expect(page.locator('#comparison-mode-notice')).toHaveText('Updating the difference map for the new quality…');
  await expect(pane(page)).not.toHaveAttribute('data-diff-key', firstKey, { timeout: 20_000 });
  await expect(page.locator('#comparison-mode-notice')).toBeHidden();
  const second = await mapSummary(page);
  // Quality 20 changes far more than quality 82.
  expect(second.nonZero).toBeGreaterThan(first.nonZero);
});

test('Next image: the previous map is not shown for it @compress', async ({ page }) => {
  await addFilesInOrder(page, [scene, alpha]);
  await page.click('#start-wizard-btn');
  await page.click('#comparison-mode-group [data-mode="difference"]');
  await expect(pane(page)).toHaveAttribute('data-diff-key', /^\d+:\d+$/, { timeout: 20_000 });
  const firstKey = await pane(page).getAttribute('data-diff-key');
  await page.click('#next-btn');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 2 of 2');
  await expect(pane(page)).not.toHaveAttribute('data-diff-key', firstKey);
  await expect(pane(page)).toHaveAttribute('data-diff-key', /^\d+:\d+$/, { timeout: 20_000 });
  expect((await mapSummary(page)).width).toBe(480);
});
