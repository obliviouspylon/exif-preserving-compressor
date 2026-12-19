// V08 performance measurement (spec 1.7.3 and 1.9). Runs the app's own
// workers in Chromium and Firefox on synthetic photo-like JPEGs and records
// each step separately: encode, decode, statistics, difference map,
// SSIMULACRA 2, SSIM, preview pass and the gain redraw.
//
//   node scripts/local-env.mjs node scripts/bench.mjs [browser ...]
//
// Results go to .cache/bench/results.json and print as a Markdown table.
// WebKit is left out: it has no OffscreenCanvas in workers, so the app
// cannot compress or score there.
import { chromium, firefox } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';

const PORT = 4174;
const SIZES = [
  [512, 384], [1024, 768], [1920, 1080], [4032, 3024], [6000, 4000], [8000, 6000],
];
const QUALITY = 82;
const RUNS = 2; // first run warms the JIT; the table reports the second

const engines = { chromium, firefox };
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(engines);

const server = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

const results = [];
try {
  for (const name of wanted) {
    const browser = await engines[name].launch(name === 'firefox'
      ? { env: { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' } } : {});
    const version = browser.version();
    for (const [w, h] of SIZES) {
      // A fresh page per size, so memory from a larger image is not counted.
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${PORT}/`);
      let row;
      try {
        row = await page.evaluate(measure, { w, h, quality: QUALITY, runs: RUNS });
      } catch (err) {
        row = { error: String(err.message || err).split('\n')[0] };
      }
      await page.close();
      const entry = { browser: name, version, width: w, height: h, mp: +(w * h / 1e6).toFixed(1), ...row };
      results.push(entry);
      console.log(JSON.stringify(entry));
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
writeFileSync('.cache/bench/results.json', JSON.stringify({ hardware, quality: QUALITY, results }, null, 2));

const ms = v => (v === undefined || v === null ? '' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
console.log(`\n${hardware.cpu}, ${hardware.cores} threads, ${hardware.memoryGB} GB, ${hardware.os}, ${hardware.date}\n`);
console.log('| Browser | Size | MP | Encode | Decode both | Statistics | Difference map | Gain redraw | SSIMULACRA 2 | SSIM | Preview pass |');
console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const r of results) {
  const cells = r.error
    ? [`failed: ${r.error}`, '', '', '', '', '', '', '']
    : [ms(r.encode), ms(r.decode), ms(r.stats), ms(r.diff), ms(r.redraw), ms(r.ssimulacra2), ms(r.ssim), ms(r.preview)];
  console.log(`| ${r.browser} ${r.version} | ${r.width} × ${r.height} | ${r.mp} | ${cells.join(' | ')} |`);
}

// Runs in the page. Builds a photo-like JPEG, compresses it with the app's
// compression worker, then analyses it with the app's analysis worker.
async function measure({ w, h, quality, runs }) {
  // Smooth gradients, hard-edged shapes and per-pixel noise, so the encoder
  // and the metrics see texture as in a photo. A fixed seed keeps it the same.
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
  const original = new File([await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })], 'bench.jpg', { type: 'image/jpeg' });

  // Compression worker, as the app calls it.
  const cw = new Worker('/worker.js');
  let nextId = 1;
  const call = (action, payload) => new Promise((resolve, reject) => {
    const id = nextId++;
    const onMsg = e => {
      if (e.data.id !== id) return;
      cw.removeEventListener('message', onMsg);
      e.data.success ? resolve(e.data.result) : reject(new Error(e.data.error));
    };
    cw.addEventListener('message', onMsg);
    cw.postMessage({ id, action, payload });
  });
  const meta = await call('extract_metadata', { file: original, name: 'bench.jpg', type: 'image/jpeg' });

  const aw = new Worker('/js/analysis-worker.js', { type: 'module' });
  await new Promise(r => aw.addEventListener('message', e => e.data.type === 'ready' && r(), { once: false }));
  let reqId = 1;
  const analyze = (msg) => new Promise((resolve) => {
    const id = reqId++;
    const onMsg = e => {
      if (e.data.type !== 'result' || e.data.id !== id) return;
      aw.removeEventListener('message', onMsg);
      resolve(e.data);
    };
    aw.addEventListener('message', onMsg);
    aw.postMessage({ type: 'analyze', id, area: 0, areaLimit: 1e12, ...msg });
  });

  let out;
  for (let run = 0; run < runs; run++) {
    const t0 = performance.now();
    const candidate = await call('compress', { file: original, quality, originalSegments: meta.originalSegments, type: 'image/jpeg' });
    const encode = performance.now() - t0;
    // Fresh keys each run, so the decode is measured and not served from cache.
    const keys = { originalKey: `o${run}`, candidateKey: `c${run}` };
    const full = await analyze({ ...keys, original, candidate, scope: 'full', stats: true, diff: true });
    if (full.status !== 'ready') throw new Error(`analysis ${full.status}: ${full.reason}`);
    const prev = await analyze({ originalKey: `po${run}`, candidateKey: `pc${run}`, original, candidate, scope: 'preview', previewEdge: 1600 });

    // Gain redraw of the whole frame, the same loop as difference-view.js.
    // The worker sends the map as a bare Uint8Array; the size is on the result.
    const diff = { data: full.diff, width: full.width, height: full.height };
    const t1 = performance.now();
    const gc = new OffscreenCanvas(diff.width, diff.height).getContext('2d');
    const pixels32 = new Uint32Array(diff.width * diff.height);
    const grey32 = new Uint32Array(256);
    for (let v = 0; v < 256; v++) { const g = Math.min(255, v * 8); grey32[v] = ((255 << 24) | (g << 16) | (g << 8) | g) >>> 0; }
    const dd = diff.data;
    for (let i = 0; i < dd.length; i++) pixels32[i] = grey32[dd[i]];
    gc.putImageData(new ImageData(new Uint8ClampedArray(pixels32.buffer), diff.width, diff.height), 0, 0);
    const redraw = performance.now() - t1;

    out = {
      originalBytes: original.size,
      candidateBytes: candidate.size,
      encode,
      decode: full.timings.decode,
      stats: full.timings.stats,
      diff: full.timings.diff,
      redraw,
      ssimulacra2: full.timings.ssimulacra2,
      ssim: full.timings.ssim,
      preview: prev.timings.decode + prev.timings.ssimulacra2 + prev.timings.ssim,
      score: full.score.ssimulacra2.score,
    };
  }
  cw.terminate();
  aw.terminate();
  return out;
}
