// Phase 2 O02: the optimizer's trial runner on real encodes.
//
// Each test imports static/js/optimizer/trials.js in the page, builds a file
// item the way upload.js does, and tests chosen qualities. All tests carry
// @compress: they need OffscreenCanvas in a worker.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixturePath, skipCompressTestsWithoutWorkerCanvas } from '../helpers/browser.js';

const scene = fixturePath('viewer', 'scene.jpg');       // 960 x 640
const orient6 = fixturePath('phase0', 'jpeg_orient6_xmp_attr.jpg');
const alpha = fixturePath('viewer', 'alpha_scene.png'); // 480 x 320, partial alpha

test.beforeEach(async ({ page }, testInfo) => {
  page.on('pageerror', err => console.log('[pageerror]', err.message));
  await skipCompressTestsWithoutWorkerCanvas(page, testInfo);
});

// Runs `body` in the page with { makeRunner, policy, mod } and returns its
// result. makeRunner(overrides) gives a trial runner for the fixture.
async function withRunner(page, path, mime, body, arg = {}) {
  const b64 = readFileSync(path).toString('base64');
  return page.evaluate(async ({ b64, mime, body, arg }) => {
    // Playwright rewrites import() in test files; this keeps a real one.
    const load = new Function('u', 'return import(u)');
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
    // eslint-disable-next-line no-new-func
    const fn = new Function('ctx', `return (${body})(ctx);`);
    return fn({ makeRunner, trials, policyMod, item, arg, load });
  }, { b64, mime, body: body.toString(), arg });
}

test('a JPEG trial is encoded, checked and scored on full-resolution pixels @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, trials, policyMod }) => {
    const policy = { ...policyMod.DEFAULT_POLICY, minSavedPct: 0 };
    const runner = await makeRunner(policy);
    const hi = await runner.full(await runner.preview(await runner.encode(85)));
    const lo = await runner.full(await runner.preview(await runner.encode(20)));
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
  expect(r.hi.preview.ssimulacra2).toEqual(expect.any(Number));
  expect(r.hi.full.ssimulacra2).toBeGreaterThan(r.lo.full.ssimulacra2);
  expect(r.hi.full.meanRgbError).toBeLessThan(r.lo.full.meanRgbError);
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

test('trial bytes match a manual encode at the same quality @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, item, load }) => {
    const { runWorkerTask } = await load('/js/worker-client.js');
    const { ensureDigest } = await load('/js/report.js');
    const runner = await makeRunner();
    const trial = await runner.encode(63);
    const manual = await runWorkerTask('compress', {
      file: item.fileObj, quality: 63, originalSegments: item.originalSegments, type: item.type,
    });
    runner.dispose();
    return { trial: trial.candidateIdentity, manual: await ensureDigest(manual) };
  });
  expect(r.trial).toBe(r.manual);
});

test('EXIF and XMP survive: the format and metadata check passes @compress', async ({ page }) => {
  const r = await withRunner(page, orient6, 'image/jpeg', async ({ makeRunner, load }) => {
    const runner = await makeRunner();
    const t = await runner.encode(70);
    runner.dispose();
    return { formatOk: t.formatOk, reasons: t.reasons };
  });
  expect(r.formatOk, r.reasons.join('; ')).toBe(true);
});

test('the colour guard is applied to full trials @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, policyMod, load }) => {
    const runner = await makeRunner({ ...policyMod.DEFAULT_POLICY, minScore: 0, minSavedPct: 0, maxMeanRgbError: 0.01 });
    const t = await runner.full(await runner.encode(50));
    runner.dispose();
    return { qualified: t.qualified, reasons: t.reasons, meanRgbError: t.full.meanRgbError };
  });
  expect(r.meanRgbError).toBeGreaterThan(0.01);
  expect(r.qualified).toBe(false);
  expect(r.reasons.join(' ')).toMatch(/exceeds the colour guard 0\.01/);
});

test('savings floors reject a candidate before scoring @compress', async ({ page }) => {
  const r = await withRunner(page, scene, 'image/jpeg', async ({ makeRunner, policyMod, load }) => {
    const runner = await makeRunner({ ...policyMod.DEFAULT_POLICY, minSavedPct: 99 });
    const t = await runner.full(await runner.encode(80));
    runner.dispose();
    return { rejected: t.rejected, full: t.full, fullChecks: runner.stats.fullChecks, reasons: t.reasons };
  });
  expect(r.rejected).toBe(true);
  expect(r.full).toBeNull();
  expect(r.fullChecks).toBe(0);
  expect(r.reasons.join(' ')).toMatch(/below the 99% minimum/);
});

test('a PNG with partial transparency is skipped with a reason before any encode @compress', async ({ page }) => {
  const r = await withRunner(page, alpha, 'image/png', async ({ makeRunner }) => {
    return makeRunner().then(() => null, e => e.message);
  });
  expect(r).toMatch(/transparency/);
});

test('16-bit and palette PNGs and oversized images are refused before encoding @compress', async ({ page }) => {
  const r = await withRunner(page, alpha, 'image/png', async ({ makeRunner }) => {
    const msg = async over => makeRunner(undefined, over).then(() => null, e => e.message);
    return {
      deep: await msg({ pngInfo: { bitDepth: 16, colorType: 2 } }),
      palette: await msg({ pngInfo: { bitDepth: 8, colorType: 3 } }),
      large: await msg({ dimensions: { width: 20000, height: 20000 } }),
    };
  });
  expect(r.deep).toMatch(/16 bits/);
  expect(r.palette).toMatch(/Palette/);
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
  expect([r.CANCELLED, 'Task cancelled']).toContain(r.err);
});
