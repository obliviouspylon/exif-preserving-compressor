// Removing a photo from the pending strip of the compressor.
import { test, expect } from '@playwright/test';
import { fixturePath, addFilesInOrder } from '../helpers/browser.js';

const paths = [fixturePath('viewer', 'scene.jpg'), fixturePath('viewer', 'alpha_scene.png'), fixturePath('../../static/samples', 'mesh-gradient-2000x1225.jpg')];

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

  // A reviewed photo can be removed too.
  await expect(page.locator('#accept-original-btn')).toBeEnabled();
  await page.click('#accept-original-btn');
  await expect(page.locator('#filmstrip-accepted .filmstrip-item')).toHaveCount(1);
  await expect(page.locator('#accepted-label')).toHaveText('Reviewed (1)');
  await remove('mesh-gradient-2000x1225.jpg').click();
  await expect(page.locator('#view-upload')).toHaveClass(/active/);
});

test('the start page opens from the compressor, and the photos stay @compress', async ({ page }) => {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  const name = page.locator('#wizard-file-name');
  await expect(name).toHaveText('scene.jpg');
  await page.click('#next-btn');
  await expect(name).toHaveText('alpha_scene.png');
  await page.click('#wizard-start-btn');
  await expect(page.locator('#view-upload')).toHaveClass(/active/);
  await expect(page.locator('#queue-list .queue-item')).toHaveCount(3);
  const bar = page.locator('#start-return');
  await expect(bar).toBeHidden();
  await page.getByRole('tab', { name: 'Replace videos' }).click();
  await expect(bar).toContainText('3 photos are still open in the compressor.');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await page.click('#start-return-btn');
  await expect(name).toHaveText('alpha_scene.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  // Taken out on the start page.
  await page.click('#wizard-start-btn');
  await page.getByRole('tab', { name: 'Local files' }).click();
  await page.getByRole('button', { name: 'Remove scene.jpg' }).click();
  await page.click('#start-wizard-btn');
  await expect(page.locator('#wizard-step-index')).toHaveText('Image 1 of 2');
});

test('removing the last photo goes back to the start page @compress', async ({ page }) => {
  await addFilesInOrder(page, paths.slice(0, 1));
  await page.click('#start-wizard-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  await page.getByRole('button', { name: 'Remove scene.jpg from this batch' }).click();
  await expect(page.locator('#view-upload')).toHaveClass(/active/);
  await expect(page.locator('.filmstrip-item')).toHaveCount(0);
});

test('reviewed photos show one row with "Show all", and two columns in the sidebar @compress', async ({ page }) => {
  await addFilesInOrder(page, paths);
  await page.click('#start-wizard-btn');
  await expect(page.locator('#wizard-file-name')).toHaveText('scene.jpg');
  // Copies of one thumbnail stand in for many photos.
  await page.evaluate(() => {
    const strip = document.getElementById('filmstrip-accepted');
    const cell = document.querySelector('.filmstrip-cell');
    strip.replaceChildren(...Array.from({ length: 14 }, () => cell.cloneNode(true)));
  });
  await page.setViewportSize({ width: 1281, height: 800 });
  const strip = page.locator('#filmstrip-accepted');
  const rows = () => strip.evaluate(el => new Set([...el.children].map(c => c.offsetTop)).size);
  const columns = () => strip.evaluate(el => new Set([...el.children].map(c => c.offsetLeft)).size);
  const height = () => strip.evaluate(el => el.clientHeight);
  const button = page.locator('#accepted-show-all-btn');
  await expect(button).toHaveText('Show all');
  expect(await height()).toBe(68);
  await button.click();
  await expect(button).toHaveText('Show less');
  expect(await rows()).toBeGreaterThan(1);
  expect(await height()).toBeGreaterThan(100);
  await page.click('#layout-toggle-btn');
  await expect(button).toBeHidden();
  expect(await columns()).toBe(2);
  expect(await page.locator('#filmstrip-pending').evaluate(el => new Set([...el.children].map(c => c.offsetLeft)).size)).toBe(2);
  expect(await strip.evaluate(el => el.scrollHeight <= el.clientHeight), 'no scroll bar of its own').toBe(true);
});
