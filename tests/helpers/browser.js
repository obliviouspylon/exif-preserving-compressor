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
  // The page's security policy allows same-origin workers only, so this asks
  // the analysis worker, which reports OffscreenCanvas support when it starts.
  const hasWorkerCanvas = await page.evaluate(() => new Promise(resolve => {
    const w = new Worker('js/analysis-worker.js', { type: 'module' });
    w.onmessage = e => {
      if (e.data.type !== 'ready') return;
      resolve(e.data.canDecode);
      w.terminate();
    };
  }));
  test.skip(!hasWorkerCanvas, 'No OffscreenCanvas in workers in this browser build');
}

// The upload progress bar pushes the queue down while files load and hides when
// the list is complete.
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

// Runs the compression worker directly and returns the compressed file.
export async function compressInWorker(page, input, { encoder = 'browser', quality = 90 } = {}) {
  const result = await page.evaluate(async ({ b64, encoder, quality }) => {
    const file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'hdr.jpg', { type: 'image/jpeg' });
    const worker = new Worker('worker.js');
    const run = (id, action, payload) => new Promise((resolve, reject) => {
      worker.onmessage = e => (e.data.success ? resolve(e.data.result) : reject(new Error(e.data.error)));
      worker.postMessage({ id, action, payload });
    });
    const { originalSegments } = await run(1, 'extract_metadata', { file, name: file.name, type: file.type });
    const blob = await run(2, 'compress', { file, quality, originalSegments, type: 'image/jpeg', sourceType: 'image/jpeg', encoder });
    worker.terminate();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  }, { b64: input.toString('base64'), encoder, quality });
  return Buffer.from(result, 'base64');
}

// Mean absolute difference per channel (0 to 255) between two images, the
// second drawn at the first one's shape, both at the smaller width. Infinity
// when their shapes differ.
export function imageDifference(page, a, b) {
  return page.evaluate(async files => {
    const [x, y] = await Promise.all(files.map(f => createImageBitmap(new Blob([Uint8Array.from(atob(f), c => c.charCodeAt(0))]))));
    if (Math.abs(x.width / x.height - y.width / y.height) > 0.02) return Infinity;
    const width = Math.min(x.width, y.width);
    const height = Math.min(x.height, y.height);
    const pixels = bitmap => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height).data;
    };
    const [p, q] = [pixels(x), pixels(y)];
    let sum = 0;
    for (let i = 0; i < p.length; i++) sum += Math.abs(p[i] - q[i]);
    return sum / p.length;
  }, [a, b].map(f => Buffer.from(f).toString('base64')));
}

// Everything in this origin's IndexedDB as text, stored files included, so a
// test can search it for something that must not be there.
export function databaseText(page) {
  return page.evaluate(async () => {
    const done = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const parts = [];
    for (const { name } of await indexedDB.databases()) {
      const db = await done(indexedDB.open(name));
      for (const store of db.objectStoreNames) {
        const [keys, values] = await Promise.all(['getAllKeys', 'getAll'].map(m => done(db.transaction(store).objectStore(store)[m]())));
        parts.push(name, store, JSON.stringify(keys));
        for (const v of values) parts.push(v instanceof Blob ? await v.text() : JSON.stringify(v));
      }
      db.close();
    }
    return parts.join('\n');
  });
}

// The table, the scores and the report on the summary are folded away.
export const openSummaryDetails = page => page.evaluate(() => { document.getElementById('summary-details').open = true; });
