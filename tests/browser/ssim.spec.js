// V06: scores in the browser, live preview then full score, approval gate.
// Since the SSIMULACRA 2 change, SSIMULACRA 2 is the primary score and SSIM
// a secondary one; both are checked against their references here.
//
// All tests carry @compress: they need OffscreenCanvas in a worker.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  fixturePath, skipCompressTestsWithoutWorkerCanvas, addFilesInOrder,
} from '../helpers/browser.js';

const root = new URL('../../', import.meta.url);
const ref = JSON.parse(readFileSync(new URL('tests/reference/ssim_reference.json', root), 'utf8'));
const ref2 = JSON.parse(readFileSync(new URL('tests/reference/ssimulacra2_reference.json', root), 'utf8')).pairs;
const scene = fixturePath('viewer', 'scene.jpg'); // 960 x 640

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

const container = page => page.locator('#comparison-container');
const acceptCompressed = page => page.locator('#accept-compressed-btn');

test('browser decode and SSIM match the scikit-image reference for every pair @compress', async ({ page }) => {
  const pairs = ref.pairs.map(p => ({
    name: p.name,
    expected: p.ssimRaw,
    a: readFileSync(fileURLToPath(new URL(p.a, root))).toString('base64'),
    b: readFileSync(fileURLToPath(new URL(p.b, root))).toString('base64'),
  }));
  const results = await page.evaluate(async pairs => {
    const blob = b64 => new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' });
    const worker = new Worker('/js/analysis-worker.js', { type: 'module' });
    const out = [];
    for (const [i, p] of pairs.entries()) {
      const r = await new Promise(resolve => {
        worker.onmessage = e => { if (e.data.type === 'result') resolve(e.data); };
        worker.postMessage({
          type: 'analyze', id: i, originalKey: `a${i}`, candidateKey: `b${i}`,
          original: blob(p.a), candidate: blob(p.b),
          area: 0, areaLimit: 1e9, scope: 'full', stats: false,
        });
      });
      out.push({ name: p.name, expected: p.expected, got: r.score ? r.score.ssim.ssimRaw : null, status: r.status });
    }
    worker.terminate();
    return out;
  }, pairs);
  for (const r of results) {
    expect(r.status, r.name).toBe('ready');
    if (r.expected === null) {
      expect(r.got, r.name).toBeNull();
    } else {
      expect(Math.abs(r.got - r.expected), r.name).toBeLessThanOrEqual(ref.tolerance);
    }
  }
});

test('browser decode and SSIMULACRA 2 match the Rust crate for every pair @compress', async ({ page }) => {
  const pairs = Object.entries(ref2).map(([name, r]) => ({
    name,
    expected: r.score ?? null,
    a: readFileSync(fileURLToPath(new URL(`tests/fixtures/ssimulacra2/${name}_a.png`, root))).toString('base64'),
    b: readFileSync(fileURLToPath(new URL(`tests/fixtures/ssimulacra2/${name}_b.png`, root))).toString('base64'),
  }));
  const results = await page.evaluate(async pairs => {
    const blob = b64 => new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' });
    const worker = new Worker('/js/analysis-worker.js', { type: 'module' });
    const out = [];
    for (const [i, p] of pairs.entries()) {
      const r = await new Promise(resolve => {
        worker.onmessage = e => { if (e.data.type === 'result') resolve(e.data); };
        worker.postMessage({
          type: 'analyze', id: i, originalKey: `a${i}`, candidateKey: `b${i}`,
          original: blob(p.a), candidate: blob(p.b),
          area: 0, areaLimit: 1e9, scope: 'full', stats: false,
        });
      });
      out.push({ name: p.name, expected: p.expected, got: r.score ? r.score.ssimulacra2.score : null, status: r.status });
    }
    worker.terminate();
    return out;
  }, pairs);
  for (const r of results) {
    expect(r.status, r.name).toBe('ready');
    if (r.expected === null) {
      expect(r.got, r.name).toBeNull();
    } else {
      // Same tolerance as tests/unit/ssimulacra2.test.js, which explains it.
      expect(Math.abs(r.got - r.expected), r.name).toBeLessThanOrEqual(0.35);
    }
  }
});

test('small image: full-resolution score in one pass, then Accept Compressed enables @compress', async ({ page }) => {
  await addFilesInOrder(page, [scene]);
  await page.click('#start-wizard-btn');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
  await expect(page.locator('#analysis-score')).toHaveText(/^SSIMULACRA 2 (>99\.9|\d+\.\d)\/100 [a-z ]+ · SSIM -?\d\.\d{4}$/);
  await expect(page.locator('#analysis-scope')).toHaveText('Full resolution');
  await expect(acceptCompressed(page)).toBeEnabled();
  await acceptCompressed(page).click();
  await expect(acceptCompressed(page)).toHaveClass(/selected/);
});

// A JPEG larger than the 1600 px preview edge, drawn in the page.
async function addLargeJpeg(page, width, height) {
  const b64 = await page.evaluate(async ({ width, height }) => {
    const c = new OffscreenCanvas(width, height);
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, width, height);
    g.addColorStop(0, '#2050c0');
    g.addColorStop(1, '#40a040');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
    for (let x = 0; x < width; x += 24) {
      ctx.fillStyle = x % 48 ? '#f0e020' : '#202020';
      ctx.fillRect(x, height / 4, 6, height / 2);
    }
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 })).arrayBuffer());
    let s = '';
    for (const v of bytes) s += String.fromCharCode(v);
    return btoa(s);
  }, { width, height });
  await page.setInputFiles('#files-input', { name: 'large.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
  await expect(page.locator('#queue-count')).toHaveText('1 Photo');
  await expect(page.locator('#upload-progress-container')).toBeHidden();
}

test('large image: preview estimate first, then full resolution; approval waits @compress', async ({ page }) => {
  // SSIMULACRA 2 on 6.4 MP takes about 5 s alone, several times that while
  // three browsers run the suite in parallel.
  test.setTimeout(120_000);
  await page.goto('/');
  await addLargeJpeg(page, 3200, 2000);
  await page.click('#start-wizard-btn');

  await expect(page.locator('#analysis-scope')).toHaveText(/^Preview estimate · 1600 px/, { timeout: 20_000 });
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'scoring');
  await expect(acceptCompressed(page)).toBeDisabled();
  await expect(page.locator('#accept-compressed-badge')).toHaveText('Scoring…');
  // The C key is ignored while scoring.
  await page.locator('#wizard-file-name').click();
  await page.keyboard.press('c');
  await expect(acceptCompressed(page)).not.toHaveClass(/selected/);

  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 90_000 });
  await expect(page.locator('#analysis-scope')).toHaveText('Full resolution');
  await expect(acceptCompressed(page)).toBeEnabled();
});

test('quality change: old score marked stale, new candidate scored, approval reset @compress', async ({ page }) => {
  await addFilesInOrder(page, [scene]);
  await page.click('#start-wizard-btn');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });
  const firstKey = await container(page).getAttribute('data-analysis-key');
  const firstScore = await page.locator('#analysis-score').textContent();
  await acceptCompressed(page).click();
  await expect(acceptCompressed(page)).toHaveClass(/selected/);
  // makeDecision advances after 100 ms; with one image it stays here.
  await page.waitForTimeout(200);

  // The stale state can last only until the new candidate is encoded, which
  // under load may be before a separate check runs. So the page records the
  // score text and button state when it first marks the score stale.
  await page.evaluate(() => {
    const el = document.getElementById('comparison-container');
    window.__stale = null;
    new MutationObserver((_, observer) => {
      if (el.dataset.analysisStale !== 'true') return;
      const btn = document.getElementById('accept-compressed-btn');
      window.__stale = { score: document.getElementById('analysis-score').textContent, selected: btn.classList.contains('selected'), disabled: btn.disabled };
      observer.disconnect();
    }).observe(el, { attributes: true });
  });
  await page.locator('#wizard-quality-slider').fill('40');
  await expect.poll(() => page.evaluate(() => window.__stale), { timeout: 20_000 }).not.toBeNull();
  const stale = await page.evaluate(() => window.__stale);
  expect(stale.score).toMatch(/updating/);
  expect(stale.selected).toBe(false);
  expect(stale.disabled).toBe(true);
  // The approval stays reset after the new score arrives.
  await expect(acceptCompressed(page)).not.toHaveClass(/selected/);

  await expect.poll(() => page.evaluate(() => {
    const d = document.getElementById('comparison-container').dataset;
    return `${d.analysisStatus}/${d.analysisStale}`;
  }), { timeout: 20_000 }).toBe('ready/false');
  const secondKey = await container(page).getAttribute('data-analysis-key');
  expect(secondKey).not.toBe(firstKey);
  await expect(page.locator('#analysis-score')).not.toHaveText(firstScore);
  await expect(acceptCompressed(page)).toBeEnabled();
});

test('fast quality changes never show an older candidate\'s score as current @compress', async ({ page }) => {
  await addFilesInOrder(page, [scene]);
  await page.click('#start-wizard-btn');
  await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 20_000 });

  // Record every key the viewer reports as not stale, with the generation of
  // the candidate on screen at that moment.
  await page.evaluate(() => {
    window.__seen = [];
    const el = document.getElementById('comparison-container');
    new MutationObserver(() => {
      if (el.dataset.analysisStale === 'false' && el.dataset.analysisStatus === 'ready') {
        window.__seen.push(el.dataset.analysisKey);
      }
    }).observe(el, { attributes: true });
  });
  for (const q of [70, 60, 50, 45, 40, 35, 30]) {
    await page.locator('#wizard-quality-slider').fill(String(q));
    await page.waitForTimeout(60);
  }
  // Wait for one state: scored and not stale. Two separate waits could pass
  // in the pending moment between them.
  await expect.poll(() => page.evaluate(() => {
    const d = document.getElementById('comparison-container').dataset;
    return `${d.analysisStatus}/${d.analysisStale}`;
  }), { timeout: 20_000 }).toBe('ready/false');
  const seen = await page.evaluate(() => window.__seen);
  const gens = seen.map(k => Number(k.split(':')[1]));
  // Keys only move forward, and the last one is the final candidate.
  expect(gens).toEqual([...gens].sort((a, b) => a - b));
  const finalKey = await container(page).getAttribute('data-analysis-key');
  expect(seen.at(-1)).toBe(finalKey);
});
