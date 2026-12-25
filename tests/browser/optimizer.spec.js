// Phase 2 O02: the optimizer's trial runner on real encodes.
//
// Each test imports static/js/optimizer/trials.js in the page, builds a file
// item the way upload.js does, and tests chosen qualities. All tests carry
// @compress: they need OffscreenCanvas in a worker.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fixturePath, addFilesInOrder, openSummaryDetails } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
// The sample at 800 x 490, about 5 times faster to search and also recommended.
const gradient = fixturePath('viewer', 'gradient_800.jpg');
const orient6 = fixturePath('phase0', 'jpeg_orient6_xmp_attr.jpg');
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320, partial alpha
// The app's sample photo, 2000 x 1225: scores about 84 at quality 82.
const sample = fileURLToPath(new URL('../../static/samples/mesh-gradient-2000x1225.jpg', import.meta.url));

test.beforeEach(({ page }) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
});

// Runs `body` in the page with { makeRunner, policy, mod } and returns its
// result. makeRunner(overrides) gives a trial runner for the fixture.
async function withRunner(page, path, mime, body, arg = {}) {
  const b64 = readFileSync(path).toString('base64');
  // Playwright rewrites import() inside functions in test files, and the page's
  // security policy blocks new Function. A script passed as a string keeps a
  // real import() and runs as Playwright's own evaluation, which the policy
  // does not cover.
  const script = `(async ({ b64, mime, arg }) => {
    const load = u => import(u);
    const trials = await load('/js/optimizer/trials.js');
    const policyMod = await load('/js/optimizer/policy.js');
    const { runWorkerTask } = await load('/js/worker-client.js');
    const file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'fixture', { type: mime });
    const meta = await runWorkerTask('extract_metadata', { file, name: file.name, type: file.type });
    const item = {
      id: 1, type: meta.detectedType, size: file.size, fileObj: file,
      originalSegments: meta.originalSegments, pngInfo: meta.pngInfo, dimensions: meta.dimensions,
    };
    const makeRunner = (policy = policyMod.DEFAULT_POLICY, itemOverrides = {}) =>
      trials.createTrialRunner({ ...item, ...itemOverrides }, policy);
    return (${body.toString()})({ makeRunner, trials, policyMod, item, arg, load });
  })(${JSON.stringify({ b64, mime, arg })})`;
  await page.goto('/');
  return page.evaluate(script);
}

test('a JPEG trial is encoded, checked and scored on full-resolution pixels @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, trials, policyMod }) => {
    const policy = { ...policyMod.DEFAULT_POLICY, minSavedPct: 0 };
    const runner = await makeRunner(policy);
    const hi = await runner.full(await runner.encode(85));
    const lo = await runner.full(await runner.encode(20));
    const encodesBefore = runner.stats.encodes;
    const again = await runner.encode(85);
    const out = {
      hi: { ...hi, blob: undefined }, lo: { ...lo, blob: undefined },
      cacheHit: again === hi, encodesAfter: runner.stats.encodes, encodesBefore,
      cache: trials.trialCacheState(), originalIdentity: runner.originalIdentity,
    };
    runner.dispose();
    return JSON.parse(JSON.stringify(out));
  });
  expect(r.hi.formatOk).toBe(true);
  expect(r.hi.full.scope).toBe('full');
  expect(r.hi.full.ssimulacra2).toBeGreaterThan(r.lo.full.ssimulacra2);
  expect(r.hi.full.meanRgbError).toBeLessThan(r.lo.full.meanRgbError);
  expect(r.hi.full.colourShift).toBeLessThan(r.lo.full.colourShift);
  expect(r.hi.full.ssim).toEqual(expect.any(Number));
  expect(r.hi.candidateIdentity).toMatch(/^[0-9a-f]{64}$/);
  expect(r.originalIdentity).toMatch(/^[0-9a-f]{64}$/);
  // Quality 20 fails the Balanced minimum of 80 and names the reason.
  expect(r.lo.qualified).toBe(false);
  expect(r.lo.reasons.join(' ')).toMatch(/SSIMULACRA 2 .* below the minimum 80/);
  // The same quality comes from the cache without a new encode.
  expect(r.cacheHit).toBe(true);
  expect(r.encodesAfter).toBe(r.encodesBefore);
});

test('trial bytes match a manual encode at the same quality, with EXIF and XMP kept @compress', async ({ page }) => {
  const r = await withRunner(page, orient6, 'image/jpeg', async ({ makeRunner, item, load }) => {
    const { runWorkerTask } = await load('/js/worker-client.js');
    const { ensureDigest } = await load('/js/report.js');
    const runner = await makeRunner();
    const trial = await runner.encode(63);
    const manual = await runWorkerTask('compress', {
      file: item.fileObj, quality: 63, originalSegments: item.originalSegments, type: item.type,
    });
    runner.dispose();
    return { trial: trial.candidateIdentity, manual: await ensureDigest(manual), formatOk: trial.formatOk, reasons: trial.reasons };
  });
  expect(r.formatOk, r.reasons.join('; ')).toBe(true);
  expect(r.trial).toBe(r.manual);
});

test('the colour shift limit is applied to full trials, and savings floors reject before scoring @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, policyMod }) => {
    const colour = await makeRunner({ ...policyMod.DEFAULT_POLICY, minScore: 0, minSavedPct: 0, maxColourShift: 0.01 });
    const a = await colour.full(await colour.encode(50));
    colour.dispose();
    const savings = await makeRunner({ ...policyMod.DEFAULT_POLICY, minSavedPct: 99 });
    const b = await savings.full(await savings.encode(80));
    savings.dispose();
    return {
      colour: { qualified: a.qualified, reasons: a.reasons, colourShift: a.full.colourShift },
      savings: { rejected: b.rejected, full: b.full, fullChecks: savings.stats.fullChecks, reasons: b.reasons },
    };
  });
  expect(r.colour.colourShift).toBeGreaterThan(0.01);
  expect(r.colour.qualified).toBe(false);
  expect(r.colour.reasons.join(' ')).toMatch(/Colour shift .* is above the limit 0\.01/);
  expect(r.savings.rejected).toBe(true);
  expect(r.savings.full).toBeNull();
  expect(r.savings.fullChecks).toBe(0);
  expect(r.savings.reasons.join(' ')).toMatch(/below the 99% minimum/);
});

// The worker's oxipng output must be the same bytes the unit tests check in
// Node: metadata byte for byte and every sample matched.
async function nodePngOutput(path, level) {
  const { optimisePngLossless } = await import('../../static/js/png/lossless.js');
  const oxipng = await import('../../static/vendor/oxipng/squoosh_oxipng.js');
  oxipng.initSync(readFileSync(new URL('../../static/vendor/oxipng/squoosh_oxipng_bg.wasm', import.meta.url)));
  const out = await optimisePngLossless(new Uint8Array(readFileSync(path)), {
    level, encode: (b, l) => oxipng.optimise(b, l, false, false),
  });
  return Buffer.from(out).toString('base64');
}

for (const [name, path] of [['transparent', alpha], ['ICC-tagged', fixturePath('phase0', 'png_icc.png')]]) {
  test(`a ${name} PNG gets one lossless oxipng trial with the same bytes as in Node @compress`, async ({ page }) => {
    const r = await withRunner(page, path, 'image/png', async ({ makeRunner }) => {
      const runner = await makeRunner();
      const t = await runner.encode(82);
      const bytes = new Uint8Array(await t.blob.arrayBuffer());
      let bin = '';
      for (const x of bytes) bin += String.fromCharCode(x);
      const out = { encoder: runner.encoder, formatOk: t.formatOk, b64: btoa(bin), saved: t.savedBytes };
      runner.dispose();
      return out;
    });
    expect(r.encoder).toBe('oxipng|jsquash-oxipng-2.3.0|level 2');
    expect(r.formatOk).toBe(true);
    expect(r.saved).toBeGreaterThan(0);
    expect(r.b64).toBe(await nodePngOutput(path, 2));
  });
}

test('animated PNGs and oversized images are refused before encoding @compress @chromium', async ({ page }) => {
  const r = await withRunner(page, alpha, 'image/png', async ({ makeRunner }) => {
    const msg = async over => makeRunner(undefined, over).then(() => null, e => e.message);
    return {
      animated: await msg({ pngInfo: { bitDepth: 8, colorType: 6, animated: true } }),
      deep: await msg({ pngInfo: { bitDepth: 16, colorType: 2, animated: false } }),
      large: await msg({ dimensions: { width: 20000, height: 20000 } }),
    };
  });
  expect(r.animated).toMatch(/Animated PNG/);
  expect(r.deep).toBeNull();
  expect(r.large).toBe('Too large for this browser');
});

test('cancel stops the runner @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, trials, load }) => {
    const runner = await makeRunner();
    const pending = runner.encode(40);
    runner.cancel();
    const err = await pending.then(() => null, e => e.message);
    const after = await runner.encode(41).then(() => null, e => e.message);
    return { err, after, CANCELLED: trials.CANCELLED };
  });
  expect(r.after).toBe(r.CANCELLED);
  expect(r.err).toBe(r.CANCELLED);
});

// ---- O03: the controller on real encodes ----

test('Balanced optimization recommends a verified candidate within budget @compress', async ({ page }) => {
  const r = await withRunner(page, gradient, 'image/jpeg', async ({ item, policyMod, load }) => {
    const { optimizeImage } = await load('/js/optimizer/controller.js');
    const { runWorkerTask } = await load('/js/worker-client.js');
    const { ensureDigest } = await load('/js/report.js');
    const stages = new Set();
    const run = optimizeImage({ ...item, quality: 82, generation: 0 }, { ...policyMod.DEFAULT_POLICY, minSavedPct: 0 }, {
      onProgress: p => stages.add(p.stage),
    });
    const res = await run.promise;
    let manual = null;
    if (res.best) {
      const blob = await runWorkerTask('compress', {
        file: item.fileObj, quality: res.best.quality, originalSegments: item.originalSegments, type: item.type,
      });
      manual = await ensureDigest(blob);
    }
    return {
      status: res.status, complete: res.complete, reasons: res.reasons, stages: [...stages],
      tested: res.testedSettings, full: res.fullyCheckedSettings, encoder: res.encoder,
      best: res.best && { quality: res.best.quality, score: res.best.full.ssimulacra2, rgb: res.best.full.meanRgbError, id: res.best.candidateIdentity },
      manual, rows: res.trials.length,
    };
  });
  expect(r.status, r.reasons.join('; ')).toBe('recommended');
  expect(r.complete).toBe(false);
  expect(r.reasons[0]).toBe('Best verified among tested candidates');
  expect(r.tested.length).toBeLessThanOrEqual(8);
  expect(r.full.length).toBeLessThanOrEqual(3);
  expect(r.stages).toEqual(expect.arrayContaining(['encode', 'full']));
  expect(r.best.score).toBeGreaterThanOrEqual(80);
  expect(r.best.rgb).toBeLessThanOrEqual(2);
  expect(r.best.id).toBe(r.manual);
  expect(r.encoder).toMatch(/^canvas-convertToBlob\|/);
});

test('a detailed image that fails at the highest quality gets no recommendation, nor does a cancelled run @compress @chromium', async ({ page }) => {
  // scene.jpg scores about 72 at quality 85, so nothing up to 85 meets Balanced.
  const r = await withRunner(page, scene, 'image/jpeg', async ({ item, policyMod, load }) => {
    const { optimizeImage } = await load('/js/optimizer/controller.js');
    const run = optimizeImage({ ...item, quality: 82, generation: 0 }, policyMod.DEFAULT_POLICY, {
      onProgress: p => { if (p.stage === 'full') run.cancel(); },
    });
    const cancelled = await run.promise;
    const res = await optimizeImage({ ...item, quality: 82, generation: 0 }, policyMod.DEFAULT_POLICY).promise;
    return {
      cancelled: { status: cancelled.status, best: cancelled.best },
      status: res.status, best: res.best, reasons: res.reasons, full: res.fullyCheckedSettings,
    };
  });
  expect(r.cancelled).toEqual({ status: 'cancelled', best: null });
  expect(r.status).toBe('no-qualifying-result');
  expect(r.best).toBeNull();
  expect(r.full).toEqual([82, 85]); // calibration, then the highest quality
  expect(r.reasons[0]).toBe('No qualifying result');
});

// oxipng saves about 3.6% on this fixture at level 2 and 4.3% at level 4. The
// second run reuses the trial cached under the 10% floor, so it also checks
// that a cached trial is judged again against the new policy.
test('a transparent PNG: the savings floor applies, a lower floor recommends it, Thorough uses level 4 @compress', async ({ page }) => {
  const r = await withRunner(page, alpha, 'image/png', async ({ item, policyMod, load }) => {
    const { optimizeImage } = await load('/js/optimizer/controller.js');
    const run = async over => {
      const res = await optimizeImage({ ...item, quality: 82, generation: 0 }, { ...policyMod.DEFAULT_POLICY, ...over }).promise;
      return {
        status: res.status, encoder: res.encoder, identical: res.best ? res.best.full.identical : null,
        tested: res.testedSettings.length, reasons: res.reasons.join(' | '),
      };
    };
    return {
      floor: await run({}),
      balanced: await run({ minSavedPct: 1 }),
      thorough: await run({ minSavedPct: 1, mode: 'thorough' }),
    };
  });
  expect(r.floor.status).toBe('no-qualifying-result');
  expect(r.floor.reasons).toMatch(/below the 10% minimum/);
  expect(r.balanced).toMatchObject({ status: 'recommended', encoder: 'oxipng|jsquash-oxipng-2.3.0|level 2', identical: true, tested: 1 });
  expect(r.thorough).toMatchObject({ status: 'recommended', encoder: 'oxipng|jsquash-oxipng-2.3.0|level 4', identical: true });
});

// ---- O04: the per-image panel in the wizard ----

test.describe('optimizer panel', () => {
  // A real optimization plus the comparison's full score: about 4 times
  // slower in Firefox than in Chromium.
  test.describe.configure({ timeout: 120_000 });
  const status = page => page.locator('#optimizer-status');
  const container = page => page.locator('#comparison-container');

  async function openWizard(page, path) {
    await addFilesInOrder(page, [path]);
    await page.click('#start-wizard-btn');
    await expect(page.locator('#view-wizard')).toHaveClass(/active/);
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  }

  test('Optimize this image: the slider is locked meanwhile, cancel unlocks it, and a finished run loads its result and approves nothing @compress', async ({ page }) => {
    await openWizard(page, sample);
    await expect(page.locator('#optimizer-estimate')).toHaveText(/^Balanced: about \d+ s/);
    const slider = page.locator('#wizard-quality-slider');
    await expect(slider).toBeEnabled();
    await page.click('#optimize-btn');
    await expect(status(page)).toContainText('Testing quality');
    await expect(slider).toBeDisabled();
    await page.click('#optimize-cancel-btn');
    await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'cancelled');
    await expect(status(page)).toContainText('Optimization cancelled');
    await expect(slider).toBeEnabled();
    await slider.fill('60');
    await expect(slider).toHaveValue('60');
    await expect(page.locator('#wizard-quality-val')).toHaveText('60');
    await expect(container(page)).toHaveAttribute('data-analysis-stale', 'false', { timeout: 30_000 });
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });

    const keyBefore = await container(page).getAttribute('data-analysis-key');
    await page.click('#optimize-btn');
    await expect(page.locator('#optimize-cancel-btn')).toBeVisible();
    await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended', { timeout: 60_000 });
    const text = await status(page).textContent();
    const quality = Number(/Recommended: quality (\d+)/.exec(text)[1]);
    expect(text).toContain('Best verified among tested candidates');
    expect(text).toContain('Not accepted yet');
    // The slider shows the tested setting; the viewer has a new candidate.
    await expect(page.locator('#wizard-quality-slider')).toHaveValue(String(quality));
    await expect(page.locator('#wizard-quality-val')).toHaveText(String(quality));
    await expect(container(page)).not.toHaveAttribute('data-analysis-key', keyBefore);
    // The comparison scores the same bytes and reaches the same verdict.
    await expect(container(page)).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
    const shown = await page.locator('#analysis-score strong').textContent();
    expect(parseFloat(shown)).toBeGreaterThanOrEqual(80);
    // Nothing was accepted.
    await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
    await expect(page.locator('#accept-original-btn')).not.toHaveClass(/selected/);
    // The table lists the trials and marks the recommendation.
    await page.click('#optimizer-candidates summary');
    await expect(page.locator('#optimizer-candidates-body tr.recommended td').first()).toHaveText(`${quality} (recommended)`);
    expect(await page.locator('#optimizer-candidates-body tr').count()).toBeGreaterThan(2);
  });

  test('an accepted compressed file is kept until the user loads the recommendation @compress @chromium', async ({ page }) => {
    await openWizard(page, gradient);
    await expect(page.locator('#accept-compressed-btn')).toBeEnabled();
    await page.click('#accept-compressed-btn');
    await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
    await page.click('#optimize-btn');
    await expect(page.locator('#optimizer-load-btn')).toBeVisible({ timeout: 60_000 });
    await expect(status(page)).toContainText('already has an accepted compressed file');
    await expect(page.locator('#wizard-quality-slider')).toHaveValue('82');
    await expect(page.locator('#accept-compressed-btn')).toHaveClass(/selected/);
    await page.click('#optimizer-load-btn');
    // Loading new bytes returns the decision to pending.
    await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);
    await expect(page.locator('#wizard-quality-slider')).not.toHaveValue('82');
  });

  test('settings: an old colour limit is not used, a preset is saved for the next visit, and invalid values are explained @compress @chromium', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('optimizer-policy-v1', JSON.stringify({ minScore: 75, preset: 'custom', maxMeanRgbError: 3 })));
    await openWizard(page, gradient);
    await page.click('#optimizer-settings summary');
    await expect(page.locator('#opt-min-score')).toHaveValue('75');
    await expect(page.locator('#opt-colour-shift')).toHaveValue('0.5');

    await page.selectOption('#opt-preset', 'conservative');
    await expect(page.locator('#optimizer-policy-summary')).toContainText('Conservative: SSIMULACRA 2 at least 90');
    await expect(page.locator('#opt-min-score')).toHaveValue('90');
    expect(JSON.parse(await page.evaluate(() => localStorage.getItem('optimizer-policy-v1'))).minScore).toBe(90);

    await page.fill('#opt-min-quality', '80');
    await page.fill('#opt-max-quality', '50');
    await page.locator('#opt-max-quality').dispatchEvent('change');
    await expect(page.locator('#optimizer-errors')).toBeVisible();
    await expect(page.locator('#optimizer-errors')).toContainText('Quality range');
  });

  test('no qualifying result keeps the current candidate @compress @chromium', async ({ page }) => {
    await openWizard(page, scene);
    const keyBefore = await container(page).getAttribute('data-analysis-key');
    await page.click('#optimize-btn');
    await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'no-qualifying-result', { timeout: 60_000 });
    await expect(status(page)).toContainText('No qualifying result. Keep the original, or relax the settings.');
    await expect(page.locator('#wizard-quality-slider')).toHaveValue('82');
    await expect(container(page)).toHaveAttribute('data-analysis-key', keyBefore);
  });
});

// ---- O05: batch optimization ----

test.describe('batch optimization', () => {
  test.describe.configure({ timeout: 180_000 });
  const batchStatus = page => page.locator('#batch-status');
  const summary = page => page.locator('#batch-summary');
  const thumb = (page, name) => page.locator(`.filmstrip-item[aria-label^="${name},"]`);

  async function openWizard(page, paths) {
    await addFilesInOrder(page, paths);
    await page.click('#start-wizard-btn');
    await expect(page.locator('#view-wizard')).toHaveClass(/active/);
    await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  }

  test('optimizes every pending image, accepts none and adds up bytes; Accept All Optimal then takes them at once @compress', async ({ page }) => {
    await openWizard(page, [scene, gradient]);
    await page.click('#batch-start-btn');
    await expect(page.locator('#batch-controls')).toBeVisible();
    await expect(batchStatus(page)).toContainText('Batch finished: 2 images', { timeout: 120_000 });
    await expect(thumb(page, 'gradient_800.jpg')).toHaveAttribute('data-opt-state', 'recommended');
    await expect(thumb(page, 'gradient_800.jpg')).toHaveAttribute('aria-label', /optimizer: recommended/);
    await expect(thumb(page, 'scene.jpg')).toHaveAttribute('data-opt-state', 'no-qualifying-result');
    // Both stay in the review queue.
    await expect(page.locator('#filmstrip-pending .filmstrip-item')).toHaveCount(2);
    await expect(page.locator('#filmstrip-accepted .filmstrip-item')).toHaveCount(0);
    await expect(summary(page)).toBeVisible();
    const text = await summary(page).textContent();
    expect(text).toMatch(/Recommended\s*1/);
    expect(text).toMatch(/No qualifying result\s*1/);
    expect(text).toMatch(/Not processed yet\s*0/);
    expect(text).toMatch(/Actual savings\s*0 Bytes/);
    expect(text).not.toMatch(/Projected savings\s*0 Bytes/);
    // Not scored again: the button is ready as soon as the photo shows.
    const states = await page.evaluate(async () => {
      const { state } = await import('./js/state.js');
      const { approvalState } = await import('./js/analysis.js');
      return state.files.filter(f => f.optimizer.status === 'recommended').map(f => [f.analysis.status, f.analysis.full.scope, approvalState(f).allowed]);
    });
    expect(states).toEqual([['ready', 'full', true]]);
    // The recommendation is loaded into its image, waiting for review.
    await thumb(page, 'gradient_800.jpg').click();
    await expect(page.locator('#accept-compressed-btn')).toBeEnabled({ timeout: 2_000 });
    await expect(page.locator('#analysis-score')).toContainText('SSIMULACRA 2');
    await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended');
    const q = Number(/Recommended: quality (\d+)/.exec(await page.locator('#optimizer-status').textContent())[1]);
    await expect(page.locator('#wizard-quality-slider')).toHaveValue(String(q));
    await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
    await expect(page.locator('#accept-compressed-btn')).not.toHaveClass(/selected/);

    // scene.jpg has no good result, so it keeps its original.
    let asked = '';
    page.on('dialog', d => { asked = d.message(); d.accept(); });
    await page.click('#accept-all-optimal-btn');
    await expect(page.locator('#accept-status')).toHaveText('2 photos accepted. 1 of them keeps its original.', { timeout: 10_000 });
    expect(asked).toContain('1 photo keeps its original');
    expect(asked).not.toContain('without a score');
    await expect(thumb(page, 'scene.jpg')).toHaveAttribute('aria-label', /original accepted/);
    await expect(thumb(page, 'gradient_800.jpg')).toHaveAttribute('aria-label', /compressed accepted/);
    await expect(page.locator('#filmstrip-accepted .filmstrip-item')).toHaveCount(2);
    await expect(page.locator('#complete-wizard-btn')).toBeVisible();
  });

  test('a quality chosen after a search without a good result counts for Accept All Optimal @compress @chromium', async ({ page }) => {
    await openWizard(page, [scene]);
    const nothingGood = () => page.evaluate(async () => {
      const { state } = await import('./js/state.js');
      const { foundNothingGood } = await import('./js/optimizer-ui.js');
      return foundNothingGood(state.files[0]);
    });
    await page.click('#optimize-btn');
    await expect(page.locator('#optimizer-status')).toContainText('No qualifying result', { timeout: 60_000 });
    expect(await nothingGood()).toBe(true);
    await page.locator('#wizard-quality-slider').fill('60');
    expect(await nothingGood()).toBe(false);
  });

  test('Accept All Optimal goes on after a photo that fails, and says so @compress @chromium', async ({ page }) => {
    await openWizard(page, [scene, gradient]);
    await page.evaluate(async () => {
      const { state } = await import('./js/state.js');
      const f = state.files[1];
      f.compressionPromise = Promise.reject(new Error('broken'));
      f.compressionPromise.catch(() => {});
      f.compressionPromise.qualityTag = f.quality;
      f.compressedBlob = null;
    });
    page.on('dialog', d => d.accept());
    await page.click('#accept-all-optimal-btn');
    await expect(page.locator('#accept-status')).toContainText('1 photo accepted. Could not be compressed: gradient_800.jpg. 1 photo left to review.', { timeout: 60_000 });
  });

  test('an image the user has decided is never queued @compress @chromium', async ({ page }) => {
    await openWizard(page, [scene, orient6]);
    await expect(page.locator('#accept-original-btn')).toBeEnabled();
    await page.click('#accept-original-btn');
    await expect(page.locator('#filmstrip-accepted .filmstrip-item')).toHaveCount(1);
    await page.click('#batch-start-btn');
    await expect.poll(() => page.evaluate(() => window.__batchOptimizer.state().total)).toBe(1);
    await expect(batchStatus(page)).toContainText('Batch finished: 1 image.', { timeout: 120_000 });
    await expect(thumb(page, 'scene.jpg')).not.toHaveAttribute('data-opt-state');
    expect(await summary(page).textContent()).toMatch(/Kept original\s*1/);
  });

  test('several images at once give the same results as one at a time @compress', async ({ page }) => {
    const run = async images => {
      await openWizard(page, [gradient, scene, orient6]);
      await page.evaluate(n => {
        window.__batchOptimizer.limits.images = n;
        window.__most = 0;
        window.__texts = [];
        document.addEventListener('optimizer-queue-change', () => {
          window.__most = Math.max(window.__most, window.__batchOptimizer.state().running.length);
          window.__texts.push(document.getElementById('batch-status').textContent);
        });
      }, images);
      await page.click('#batch-start-btn');
      await expect(batchStatus(page)).toContainText('Batch finished: 3 images', { timeout: 120_000 });
      expect(await page.evaluate(() => window.__most)).toBe(images);
      expect((await page.evaluate(() => window.__texts)).some(t => /and [12] more/.test(t))).toBe(images > 1);
      // A script passed as a string keeps a real import(), see withRunner.
      return page.evaluate(`import('/js/state.js').then(({ state }) => state.files.map(f => [
        f.name, f.optimizer.status, f.quality, f.optimizer.result.trials.map(t => t.candidateIdentity),
      ]))`);
    };
    expect(await run(3)).toEqual(await run(1));
  });

  test('pause holds the batch, skip cancels one image, stop drops the rest @compress', async ({ page }) => {
    await openWizard(page, [sample, scene, orient6]);
    await page.evaluate(() => { window.__batchOptimizer.limits.images = 1; });
    await page.click('#batch-start-btn');
    await expect(batchStatus(page)).toContainText('Optimizing');
    await page.click('#batch-pause-btn');
    await expect(batchStatus(page)).toContainText('Batch paused: 0 of 3 done');
    await expect(page.locator('#batch-pause-btn')).toHaveText('Resume');
    // While paused, the running image makes no progress.
    const tested = () => page.evaluate(() => {
      const f = window.__batchOptimizer.state().current;
      return f && f.optimizer.progress ? f.optimizer.progress.tested : 0;
    });
    await page.waitForTimeout(500);
    const before = await tested();
    await page.waitForTimeout(1500);
    expect(await tested()).toBe(before);
    // Skip while paused: the image is cancelled and the next one waits.
    await page.click('#batch-skip-btn');
    await expect(thumb(page, 'mesh-gradient-2000x1225.jpg')).toHaveAttribute('data-opt-state', 'cancelled');
    await expect(batchStatus(page)).toContainText('Batch paused: 1 of 3 done');
    await page.waitForTimeout(500);
    await expect(page.locator('.filmstrip-item').nth(1)).toHaveAttribute('data-opt-state', 'queued');
    await page.click('#batch-stop-btn');
    await expect(batchStatus(page)).toContainText('Batch stopped');
    await expect(page.locator('#batch-start-btn')).toBeVisible();
    // The images that never started are back to not optimized.
    await expect(page.locator('.filmstrip-item').nth(1)).not.toHaveAttribute('data-opt-state');
    await expect(page.locator('.filmstrip-item').nth(2)).not.toHaveAttribute('data-opt-state');
    expect(await summary(page).textContent()).toMatch(/Not processed yet\s*3/);
  });
});

// ---- O06: navigation during a run, and the report ----

// Splits one CSV line, with quoted cells (the encoder has commas).
function csvLine(line) {
  const out = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cell); cell = ''; } else cell += ch;
  }
  out.push(cell);
  return out;
}

test('a run finishes into its own image after navigation, and the report records it @compress @chromium', async ({ page }) => {
  test.setTimeout(180_000);
  const ready = () => expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-status', 'ready', { timeout: 30_000 });
  const thumb = name => page.locator(`.filmstrip-item[aria-label^="${name},"]`);
  await addFilesInOrder(page, [sample, orient6]);
  await page.click('#start-wizard-btn');
  await ready();
  await page.click('#optimize-btn');
  await expect(page.locator('#optimizer-status')).toContainText('Testing quality');
  // Move to the other image while the run goes on.
  await thumb('jpeg_orient6_xmp_attr.jpg').click();
  await ready();
  const otherKey = await page.locator('#comparison-container').getAttribute('data-analysis-key');
  await expect(thumb('mesh-gradient-2000x1225.jpg')).toHaveAttribute('data-opt-state', 'recommended', { timeout: 120_000 });
  // The image on screen is untouched.
  await expect(page.locator('#wizard-quality-slider')).toHaveValue('82');
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'none');
  await expect(page.locator('#comparison-container')).toHaveAttribute('data-analysis-key', otherKey);
  // Back on the optimized image, its recommendation is loaded.
  await thumb('mesh-gradient-2000x1225.jpg').click();
  await expect(page.locator('#optimizer-group')).toHaveAttribute('data-status', 'recommended');
  const q = /Recommended: quality (\d+)/.exec(await page.locator('#optimizer-status').textContent())[1];
  await expect(page.locator('#wizard-quality-slider')).toHaveValue(q);
  await ready();
  await expect(page.locator('#accept-compressed-btn')).toBeEnabled();
  await page.click('#accept-compressed-btn');
  await expect(thumb('jpeg_orient6_xmp_attr.jpg')).toHaveClass(/active/);
  await ready();
  await page.click('#accept-original-btn');
  await expect(page.locator('#complete-wizard-btn')).toBeVisible({ timeout: 30_000 });
  await page.click('#complete-wizard-btn');
  await expect(page.locator('#view-summary')).toHaveClass(/active/);
  await expect(page.locator('#stats-from-optimizer')).toHaveText('1 of 1');
  await openSummaryDetails(page);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download-report-btn')]);
  const csv = await (await download.createReadStream()).toArray().then(c => Buffer.concat(c).toString('utf8'));
  const [header, first, second] = csv.trim().split('\r\n').map(csvLine);
  const col = name => header.indexOf(name);
  expect(first[col('name')]).toBe('mesh-gradient-2000x1225.jpg');
  expect(first[col('optimizerStatus')]).toBe('recommended');
  expect(first[col('optimizerQuality')]).toBe(q);
  expect(first[col('candidateFromOptimizer')]).toBe('true');
  expect(first[col('optimizerEncoder')]).toMatch(/^canvas-convertToBlob\|/);
  expect(first[col('optimizerComplete')]).toBe('false');
  expect(second[col('optimizerStatus')]).toBe('');
  expect(second[col('candidateFromOptimizer')]).toBe('false');
});

test('a different metadata plan is a different trial: new cache key, bytes counted after reinsertion @compress @chromium', async ({ page }) => {
  const r = await withRunner(page, orient6, 'image/jpeg', async ({ makeRunner, item }) => {
    const full = makeRunner();
    // The same image with its APP1 segments dropped from the plan.
    const lean = makeRunner(undefined, { originalSegments: item.originalSegments.filter(s => s.marker !== 0xE1) });
    const [a, b] = await Promise.all([full, lean]);
    const ta = await a.encode(80);
    const tb = await b.encode(80);
    const out = {
      keys: [ta.key, tb.key], bytes: [ta.finalBytes, tb.finalBytes],
      app1: item.originalSegments.filter(s => s.marker === 0xE1).reduce((n, s) => n + s.data.byteLength, 0),
    };
    a.dispose(); b.dispose();
    return out;
  });
  expect(r.app1).toBeGreaterThan(0);
  expect(r.keys[0]).not.toBe(r.keys[1]);
  // The APP1 bytes (plus 4 bytes of marker and length per segment) are in the count.
  expect(r.bytes[0] - r.bytes[1]).toBeGreaterThanOrEqual(r.app1);
});

test('a trial whose file was dropped is encoded again before its full check @compress @chromium', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, trials }) => {
    trials.setMaxBlobs(4);
    const runner = await makeRunner();
    const first = await runner.encode(80);
    const id = first.candidateIdentity;
    for (const q of [60, 61, 62, 63, 64]) await runner.encode(q);
    const dropped = first.evicted && !first.blob;
    const before = runner.stats.encodes;
    await runner.full(first);
    const out = {
      dropped, same: first.candidateIdentity === id, score: first.full && first.full.ssimulacra2,
      held: !!first.blob && !first.evicted, extraEncodes: runner.stats.encodes - before,
      cached: (await runner.encode(80)) === first,
    };
    runner.dispose();
    return out;
  });
  expect(r).toEqual({ dropped: true, same: true, score: expect.any(Number), held: true, extraEncodes: 1, cached: true });
});

test('Thorough re-encodes an evicted winner and checks it is the same bytes @compress @chromium', async ({ page }) => {
  test.setTimeout(120_000);
  const r = await withRunner(page, gradient, 'image/jpeg', async ({ item, trials, policyMod, load }) => {
    trials.setMaxBlobs(4);
    const { optimizeImage } = await load('/js/optimizer/controller.js');
    const { sha256Hex } = await load('/js/report.js');
    const policy = { ...policyMod.DEFAULT_POLICY, mode: 'thorough', minQuality: 60, minSavedPct: 0 };
    const res = await optimizeImage({ ...item, quality: 82, generation: 0 }, policy).promise;
    return {
      status: res.status, reasons: res.reasons, complete: res.complete, quality: res.best && res.best.quality,
      hasBlob: !!(res.best && res.best.blob), id: res.best && res.best.candidateIdentity,
      sha: res.best && res.best.blob ? await sha256Hex(res.best.blob) : null,
      tested: res.testedSettings.length, pruned: res.trials.filter(t => t.status === 'size-pruned').length,
    };
  });
  expect(r.status, r.reasons.join('; ')).toBe('recommended');
  expect(r.complete).toBe(true);
  expect(r.tested).toBe(26);
  // More than 4 qualities came after the winner, so its file was evicted.
  expect(85 - r.quality).toBeGreaterThan(4);
  expect(r.hasBlob).toBe(true);
  expect(r.sha).toBe(r.id);
});
