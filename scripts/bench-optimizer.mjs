// O06 optimizer measurement (spec 2.3 "Expected running time" and 2.6).
// Runs the app's optimizer (controller.js) in Chromium and Firefox on the
// app's sample photo, a detailed test scene and synthetic photo-like JPEGs
// of 2, 12 and 24 MP, in Fast, Balanced and, on the small images, Thorough.
//
//   node scripts/local-env.mjs node scripts/bench-optimizer.mjs [browser ...]
//
// Records per run: outcome, recommended quality and bytes, full score, mean
// RGB error, colour shift, encodes, full checks, elapsed time against the UI's estimate,
// and in Chromium the main thread's peak JS heap (workers are not counted).
// Results go to .cache/bench/optimizer.json and print as Markdown tables.
import { chromium, firefox } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';

const PORT = 4175;
const engines = { chromium, firefox };
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(engines);

const b64 = p => readFileSync(p).toString('base64');
const CASES = [
  { image: 'sample 2000 × 1225', file: b64('static/samples/mesh-gradient-2000x1225.jpg'), modes: ['fast', 'balanced', 'thorough'] },
  { image: 'scene 960 × 640', file: b64('tests/fixtures/viewer/scene.jpg'), modes: ['balanced', 'thorough'] },
  { image: 'synthetic 1920 × 1080', synth: [1920, 1080], modes: ['fast', 'balanced', 'thorough'] },
  { image: 'synthetic 4032 × 3024', synth: [4032, 3024], modes: ['fast', 'balanced'] },
  { image: 'synthetic 6000 × 4000', synth: [6000, 4000], modes: ['fast', 'balanced'] },
  // The synthetic images are noisy and never qualify, so their runs stop
  // early. This large image qualifies and takes the search's full path.
  { image: 'sample scaled to 6000 × 3675', file: b64('static/samples/mesh-gradient-2000x1225.jpg'), scale: 3, modes: ['fast', 'balanced'] },
];
const ONLY = process.env.BENCH_ONLY;

const server = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

const results = [];
try {
  for (const name of wanted) {
    const browser = await engines[name].launch(name === 'firefox'
      ? { env: { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' } } : {});
    const version = browser.version();
    for (const c of CASES.filter(c => !ONLY || c.image.includes(ONLY))) {
      for (const mode of c.modes) {
        // A fresh page per run: no cache or heap carried over.
        const page = await browser.newPage();
        page.setDefaultTimeout(0);
        await page.goto(`http://127.0.0.1:${PORT}/`);
        let row;
        try {
          row = await page.evaluate(measure, { file: c.file || null, synth: c.synth || null, scale: c.scale || 1, mode, engine: name });
        } catch (err) {
          row = { error: String(err.message || err).split('\n')[0] };
        }
        await page.close();
        const entry = { browser: name, version, image: c.image, mode, ...row };
        results.push(entry);
        console.log(JSON.stringify(entry));
      }
    }
    await browser.close();
  }
} finally {
  server.kill();
}

const hardware = {
  cpu: os.cpus()[0].model.trim(),
  cores: os.cpus().length,
  memoryGB: Math.round(os.totalmem() / 2 ** 30),
  os: `${os.type()} ${os.release()}`,
  date: new Date().toISOString().slice(0, 10),
};
mkdirSync('.cache/bench', { recursive: true });
writeFileSync(ONLY ? '.cache/bench/optimizer-only.json' : '.cache/bench/optimizer.json', JSON.stringify({ hardware, results }, null, 2));

const kb = v => `${(v / 1024).toFixed(0)} KB`;
console.log(`\n${hardware.cpu}, ${hardware.cores} threads, ${hardware.memoryGB} GB, ${hardware.os}, ${hardware.date}\n`);
console.log('| Browser | Image | MP | Mode | Outcome | Quality | Bytes (original) | SSIMULACRA 2 | RGB error | Encodes | Full checks | Time | Estimate | Peak heap |');
console.log('|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const r of results) {
  if (r.error) {
    console.log(`| ${r.browser} | ${r.image} | | ${r.mode} | failed: ${r.error} |||||||||`);
    continue;
  }
  const b = r.best;
  console.log(`| ${r.browser} ${r.version} | ${r.image} | ${r.mp} | ${r.mode} | ${r.status}${r.stopReason ? ` (${r.stopReason})` : ''} | ` +
    `${b ? b.quality : ''} | ${b ? kb(b.bytes) : ''} (${kb(r.originalBytes)}) | ${b ? b.score.toFixed(2) : ''} | ${b ? b.rgb.toFixed(2) : ''} | ` +
    `${r.encodes} | ${r.fullChecks} | ${(r.elapsedMs / 1000).toFixed(1)} s | ${r.estimate} | ${r.peakHeapMB ? `${r.peakHeapMB} MB` : 'n/a'} |`);
}

// Colour shift and mean RGB error at every fully checked quality.
console.log('\n| Browser | Image | Mode | Quality: SSIMULACRA 2 / colour shift / mean RGB error |');
console.log('|---|---|---|---|');
for (const r of results) {
  if (r.error || !r.fullRows.length) continue;
  const cells = r.fullRows.map(t => `${t.quality}: ${t.full.toFixed(1)} / ${t.shift.toFixed(2)} / ${t.rgb.toFixed(2)}`).join(', ');
  console.log(`| ${r.browser} | ${r.image} | ${r.mode} | ${cells} |`);
}

// Runs in the page.
async function measure({ file, synth, scale, mode, engine }) {
  const load = u => import(u);
  const { optimizeImage } = await load('/js/optimizer/controller.js');
  const { DEFAULT_POLICY } = await load('/js/optimizer/policy.js');
  const { estimateSeconds, formatEstimate } = await load('/js/optimizer/search.js');
  const { runWorkerTask } = await load('/js/worker-client.js');

  let original;
  if (file) {
    original = new File([Uint8Array.from(atob(file), ch => ch.charCodeAt(0))], 'bench.jpg', { type: 'image/jpeg' });
    if (scale > 1) {
      const bmp = await createImageBitmap(original);
      const canvas = new OffscreenCanvas(bmp.width * scale, bmp.height * scale);
      canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
      original = new File([await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })], 'bench.jpg', { type: 'image/jpeg' });
    }
  } else {
    // The same photo-like picture as scripts/bench.mjs: gradients, shapes, noise.
    const [w, h] = synth;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#3a6ea5');
    grad.addColorStop(0.5, '#e8c07d');
    grad.addColorStop(1, '#2f4f2f');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 300; i++) {
      ctx.fillStyle = `hsl(${rand() * 360} 60% ${30 + rand() * 40}%)`;
      ctx.beginPath();
      ctx.ellipse(rand() * w, rand() * h, rand() * w / 10 + 4, rand() * h / 10 + 4, rand() * 3, 0, Math.PI * 2);
      ctx.fill();
    }
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const n = (rand() - 0.5) * 24;
      d[i] += n; d[i + 1] += n; d[i + 2] += n;
    }
    ctx.putImageData(img, 0, 0);
    original = new File([await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })], 'bench.jpg', { type: 'image/jpeg' });
  }
  const meta = await runWorkerTask('extract_metadata', { file: original, name: 'bench.jpg', type: 'image/jpeg' });
  const item = {
    id: 1, name: 'bench.jpg', type: meta.detectedType, size: original.size, fileObj: original,
    originalSegments: meta.originalSegments, pngInfo: meta.pngInfo, dimensions: meta.dimensions,
    quality: 82, generation: 0,
  };
  const mp = (meta.dimensions.width * meta.dimensions.height) / 1e6;
  const policy = { ...DEFAULT_POLICY, mode, maxElapsedMs: 15 * 60_000 };
  const estimate = formatEstimate(estimateSeconds(policy, mp, engine));

  let peak = 0;
  const sample = () => { if (performance.memory) peak = Math.max(peak, performance.memory.usedJSHeapSize); };
  const timer = setInterval(sample, 250);
  const t0 = performance.now();
  const res = await optimizeImage(item, policy, { startQuality: 82 }).promise;
  const elapsedMs = performance.now() - t0;
  clearInterval(timer);
  sample();

  return {
    mp: +mp.toFixed(1),
    originalBytes: original.size,
    status: res.status,
    stopReason: res.stopReason,
    reasons: res.reasons,
    encodes: res.testedSettings.length,
    fullChecks: res.fullyCheckedSettings.length,
    elapsedMs,
    estimate,
    peakHeapMB: peak ? Math.round(peak / 2 ** 20) : null,
    best: res.best ? {
      quality: res.best.quality, bytes: res.best.finalBytes,
      score: res.best.full.ssimulacra2, rgb: res.best.full.meanRgbError,
    } : null,
    fullRows: res.trials.filter(t => typeof t.full === 'number')
      .map(t => ({ quality: t.quality, full: t.full, shift: t.colourShift, rgb: t.meanRgbError })),
  };
}
