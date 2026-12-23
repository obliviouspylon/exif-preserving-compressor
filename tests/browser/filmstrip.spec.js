// Removing a photo from the pending strip of the compressor.
import { test, expect } from '@playwright/test';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder } from '../helpers/browser.js';

const paths = [fixturePath('viewer', 'scene.jpg'), fixturePath('viewer', 'alpha_scene.png'), fixturePath('../../static/samples', 'mesh-gradient-2000x1225.jpg')];

test.beforeEach(async ({ page }, testInfo) => {
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

test('a pending photo can be removed from the strip, and a click on the picture still opens it @compress', async ({ page }) => {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  const ready = () => expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  await ready();
  const name = page.locator('#wizard-file-name');
  const thumbs = page.locator('#filmstrip-pending .filmstrip-item');
  const remove = file => page.getByRole('button', { name: `Remove ${file} from this batch` });

  // The trash can shows on hover.
  await page.mouse.move(0, 0);
  await expect(remove('alpha_scene.png')).toHaveCSS('opacity', '0');
  await thumbs.nth(1).hover();
  await expect(remove('alpha_scene.png')).toHaveCSS('opacity', '1');
  await thumbs.nth(1).click({ position: { x: 15, y: 27 } });
  await expect(name).toHaveText('alpha_scene.png');
  await ready();

  // Another photo goes: the one on screen stays.
  await remove('scene.jpg').click();
  await expect(thumbs).toHaveCount(2);
  await expect(name).toHaveText('alpha_scene.png');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 1 of 2');

  // The one on screen goes: the next one opens.
  await remove('alpha_scene.png').click();
  await expect(name).toHaveText('mesh-gradient-2000x1225.jpg');
  await expect(thumbs).toHaveCount(1);

  // A reviewed photo has no trash can.
  await expect(page.locator('#accept-original-btn')).toBeEnabled();
  await page.click('#accept-original-btn');
  await expect(page.locator('#filmstrip-accepted .filmstrip-item')).toHaveCount(1);
  await expect(remove('mesh-gradient-2000x1225.jpg')).toBeHidden();
});

test('removing the last photo goes back to the start page @compress', async ({ page }) => {
  await addFilesInOrder(page, paths.slice(0, 1));
  await page.click('#start-wizard-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  await page.getByRole('button', { name: 'Remove scene.jpg from this batch' }).click();
  await expect(page.locator('#view-upload')).toHaveClass(/active/);
  await expect(page.locator('.filmstrip-item')).toHaveCount(0);
});
