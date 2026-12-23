// The "Measure the library" panel in the gallery (A04g). It runs
// measure.js with the real optimizer and shows the numbers the P0 gate needs.
// The report downloads as JSON and stays on this device.
import { immich } from './client.js';
import { measureLibrary, DEFAULT_SAMPLE_SIZE } from './measure.js';
import { runWorkerTask } from '../worker-client.js';
import { optimizeImage } from '../optimizer/controller.js';
import { policyFromPreset, policyForEncoder } from '../optimizer/policy.js';
import { encoderFor } from '../jpeg/encoder.js';
import { state } from '../state.js';
import { formatBytes } from '../format.js';

const $ = id => document.getElementById(id);
const startBtn = $('measure-start-btn');
const cancelBtn = $('measure-cancel-btn');
const downloadBtn = $('measure-download-btn');
const statusEl = $('measure-status');
const resultEl = $('measure-result');
const sizeInput = $('measure-sample-size');
const namesInput = $('measure-include-names');
const mozjpegInput = $('measure-mozjpeg');

let controller = null;
let currentRun = null;
let report = null;
// Measurement files never enter the queue. Their IDs stay clear of it.
let nextId = 1_000_000_000;

// The checkbox follows the app's MozJPEG setting until the user changes it
// here. A change here applies to the measurement only.
let encoderChosen = false;
mozjpegInput.checked = state.jpegEncoder === 'mozjpeg';
mozjpegInput.addEventListener('change', () => { encoderChosen = true; });
$('gallery-measure').addEventListener('toggle', () => {
  if (!encoderChosen && !controller) mozjpegInput.checked = state.jpegEncoder === 'mozjpeg';
});

// One verified original through the Phase 2 optimizer, Balanced preset.
async function optimizeFile(file, encoder) {
  const meta = await runWorkerTask('extract_metadata', { file, name: file.name, type: file.type });
  const fileItem = {
    id: nextId++, name: file.name, type: meta.detectedType, size: file.size, fileObj: file,
    originalSegments: meta.originalSegments, pngInfo: meta.pngInfo, dimensions: meta.dimensions,
    generation: 0, analysis: null, quality: state.globalQuality || 80, decision: 'pending',
    jpegEncoder: encoder,
  };
  currentRun = optimizeImage(fileItem, policyForEncoder(policyFromPreset('balanced'), encoderFor(fileItem)), { startQuality: fileItem.quality });
  const r = await currentRun.promise;
  currentRun = null;
  return {
    status: r.status,
    finalBytes: r.best ? r.best.finalBytes : null,
    quality: r.best ? r.best.quality : null,
    score: r.best && r.best.full ? r.best.full.ssimulacra2 : null,
  };
}

const pct = v => (v === null || v === undefined ? 'n/a' : `${(100 * v).toFixed(1)}%`);

function row(term, value) {
  const tr = document.createElement('tr');
  const th = document.createElement('th');
  th.scope = 'row';
  th.textContent = term;
  const td = document.createElement('td');
  td.textContent = value;
  tr.append(th, td);
  return tr;
}

function renderReport(r) {
  const c = r.census;
  const table = document.createElement('table');
  table.className = 'measure-table';
  const caption = document.createElement('caption');
  caption.textContent = `Library measurement, Immich ${r.server.version}`;
  table.append(caption);
  const tbody = document.createElement('tbody');
  const cat = (label, k) => row(label, `${c.byCategory[k].count.toLocaleString()} (${formatBytes(c.byCategory[k].bytes)})`);
  tbody.append(
    row('Assets read', `${c.total.toLocaleString()} (${formatBytes(c.totalBytes)})`),
    cat('JPEG', 'jpeg'), cat('PNG', 'png'), cat('HEIC or HEIF', 'heic'), cat('Other images', 'otherImage'), cat('Videos', 'video'),
    row('Eligible: JPEG and PNG', `${c.eligible.count.toLocaleString()}, ${pct(c.eligible.share)} of assets, ${pct(c.eligible.byteShare)} of bytes`),
    row('Eligible but protected', Object.entries(c.protection).map(([k, v]) => `${k} ${v}`).join(', ') || 'None'),
    row('Eligible, in a shared album', c.sharedAlbum.toLocaleString()),
    row('Pass every rule', `${c.passing.count.toLocaleString()} (${formatBytes(c.passing.bytes)})`),
    row('Manual faces in the sample', r.faces.checked ? `${r.faces.withManualFaces} of ${r.faces.sampled}` : 'Not checked: the key lacks face.read'),
    row('Sample', `${r.sampleSize} photos, ${r.downloadFailures} failed to download or verify`),
    row('JPEG encoder', r.encoder === 'mozjpeg' ? 'MozJPEG' : 'Browser'),
  );
  if (r.savings) {
    tbody.append(
      row('Saved on the sample', `${pct(r.savings.savedFraction)} (${Math.round(r.savings.level * 100)}% interval ${pct(r.savings.low)} to ${pct(r.savings.high)})`),
      row('Projected saving', `${formatBytes(r.savings.projectedSavedBytes)} (${formatBytes(r.savings.projectedLowBytes)} to ${formatBytes(r.savings.projectedHighBytes)}) of ${formatBytes(r.savings.basisBytes)}`),
    );
  } else {
    tbody.append(row('Projected saving', 'No sample was measured'));
  }
  table.append(tbody);
  resultEl.replaceChildren(table);
}

startBtn.addEventListener('click', async () => {
  if (!immich.connected || controller) return;
  const sampleSize = Math.max(1, Math.min(200, Math.round(Number(sizeInput.value) || DEFAULT_SAMPLE_SIZE)));
  const encoder = mozjpegInput.checked ? 'mozjpeg' : 'browser';
  controller = new AbortController();
  report = null;
  startBtn.disabled = true;
  mozjpegInput.disabled = true;
  cancelBtn.hidden = false;
  downloadBtn.hidden = true;
  resultEl.replaceChildren();
  statusEl.textContent = 'Reading the library…';
  try {
    report = await measureLibrary(immich, {
      sampleSize,
      includeNames: namesInput.checked,
      signal: controller.signal,
      encoder,
      optimize: file => optimizeFile(file, encoder),
      onProgress: p => {
        if (p.phase === 'census') statusEl.textContent = `Reading the library: ${p.loaded.toLocaleString()} assets…`;
        else if (p.phase === 'shared') statusEl.textContent = 'Finding shared albums…';
        else statusEl.textContent = `Measuring the sample: ${p.done} of ${p.total} photos done…`;
      },
    });
    statusEl.textContent = 'Measurement finished. Nothing was changed in Immich.';
    renderReport(report);
    downloadBtn.hidden = false;
  } catch (err) {
    statusEl.textContent = err?.name === 'AbortError' ? 'Measurement cancelled.' : `The measurement stopped: ${err?.message || err}`;
  } finally {
    controller = null;
    startBtn.disabled = false;
    mozjpegInput.disabled = false;
    cancelBtn.hidden = true;
  }
});

cancelBtn.addEventListener('click', () => {
  controller?.abort();
  currentRun?.cancel();
});

downloadBtn.addEventListener('click', () => {
  if (!report) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `immich-p0-measurement-${report.finished.slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Disconnecting stops a run and clears the result.
immich.onChange(s => {
  if (s.connected) return;
  controller?.abort();
  currentRun?.cancel();
  report = null;
  resultEl.replaceChildren();
  statusEl.textContent = '';
  downloadBtn.hidden = true;
});
