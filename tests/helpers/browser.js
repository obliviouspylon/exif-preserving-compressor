// Shared helpers for the Playwright browser tests.
import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export const fixturePath = (folder, name) =>
  fileURLToPath(new URL(`../fixtures/${folder}/${name}`, import.meta.url));

// The compressor draws in OffscreenCanvas inside its worker. Playwright's
// Windows WebKit build has no OffscreenCanvas in workers, although Safari 16.4
// and later has it. Tests tagged @compress skip there; Safari is tested by
// hand in V08. Call from a beforeEach hook.
export async function skipCompressTestsWithoutWorkerCanvas(page, testInfo) {
  if (!testInfo.tags.includes('@compress')) return;
  await page.goto('/');
  const hasWorkerCanvas = await page.evaluate(() => new Promise(resolve => {
    const src = 'postMessage(typeof OffscreenCanvas !== "undefined")';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = e => { resolve(e.data); w.terminate(); };
  }));
  test.skip(!hasWorkerCanvas, 'No OffscreenCanvas in workers in this browser build');
}

// The upload progress bar hides 500 ms after the queue appears, which moves
// the Start button up. Clicking before that can miss the button.
export async function waitForQueueReady(page) {
  await expect(page.locator('#upload-progress-container')).toBeHidden();
}

// The app reads the files of one selection concurrently and queues each file
// when its metadata is ready, so the queue order varies between runs (V01
// audit F5). Adding the files one selection at a time fixes the order.
export async function addFilesInOrder(page, paths) {
  await page.goto('/');
  for (const [i, path] of paths.entries()) {
    await page.setInputFiles('#files-input', path);
    await expect(page.locator('#queue-count')).toHaveText(`${i + 1} Photo${i > 0 ? 's' : ''}`);
  }
  await waitForQueueReady(page);
}
