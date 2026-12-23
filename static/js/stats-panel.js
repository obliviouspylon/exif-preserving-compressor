// ---------------------------------
// RESULTS ROW AND ADVANCED STATISTICS (spec 1.2 and 1.7.1)
// ---------------------------------
// The sizes line and the collapsible Advanced statistics list under the
// viewer. Every value comes from the analysis of the current candidate;
// opening the panel computes nothing and never starts an encode.
import { formatBytes } from './format.js';
import { currentAnalysis } from './report.js';

const STORAGE_KEY = 'compressor-advanced-open';

const sizesEl = document.getElementById('analysis-sizes');
const details = document.getElementById('advanced-stats');
const list = document.getElementById('advanced-stats-list');

details.open = localStorage.getItem(STORAGE_KEY) === 'true';
details.addEventListener('toggle', () => localStorage.setItem(STORAGE_KEY, String(details.open)));

const num = (v, digits) => (v === null || v === undefined ? 'None' : v.toFixed(digits));

function renderSizes(fileItem) {
  const blob = fileItem.compressedBlob;
  const a = fileItem.analysis;
  const original = `<span class="sizes-from">Original <strong>${formatBytes(fileItem.size)}</strong>`;
  if (!blob || (a && a.stale)) {
    sizesEl.innerHTML = `${original} → </span>Candidate: encoding…`;
    return;
  }
  const saved = fileItem.size - blob.size;
  const pct = (100 * Math.abs(saved)) / fileItem.size;
  const change = saved >= 0
    ? `<span class="saved">Saved ${pct.toFixed(1)}%</span>`
    : `<span class="grew">Larger by ${pct.toFixed(1)}%</span>`;
  sizesEl.innerHTML = `${original}<span class="visually-hidden"> → Candidate </span></span><span class="sizes-to">${formatBytes(blob.size)}</span><span class="visually-hidden"> · </span>${change}`;
}

function rows(fileItem) {
  const a = currentAnalysis(fileItem);
  const blob = fileItem.compressedBlob;
  const out = [];
  if (!a || !a.stats) {
    const why = !fileItem.analysis ? 'Waiting for the candidate.'
      : fileItem.analysis.stale ? 'Updating for the new quality.'
      : fileItem.analysis.reason || 'Calculating.';
    out.push(['Status', why]);
  } else {
    const s = a.stats;
    const sc = a.full || a.preview;
    if (sc) {
      const s2 = sc.ssimulacra2;
      out.push(['Scope', `${a.full ? 'Full resolution' : 'Preview estimate'}, ${sc.measuredWidth} × ${sc.measuredHeight} px`]);
      if (s2.score !== null) {
        out.push(['SSIMULACRA 2', `${s2.score.toFixed(4)} (${s2.algorithm})`]);
        if (s2.scoreBlack !== null) {
          out.push(['SSIMULACRA 2 over black / white', `${s2.scoreBlack.toFixed(4)} / ${s2.scoreWhite.toFixed(4)}, lower one used`]);
        }
        if (a.full && a.preview && a.preview.ssimulacra2.score !== null) {
          out.push(['SSIMULACRA 2 preview estimate', a.preview.ssimulacra2.score.toFixed(4)]);
        }
      } else {
        out.push(['SSIMULACRA 2', s2.unavailable || 'Not available']);
      }
      const ssim = sc.ssim;
      if (ssim.ssimRaw !== null) {
        out.push(['SSIM, raw', `${ssim.ssimRaw.toFixed(6)} (${ssim.algorithm})`]);
        if (ssim.ssimBlack !== null) {
          out.push(['SSIM over black / white', `${ssim.ssimBlack.toFixed(6)} / ${ssim.ssimWhite.toFixed(6)}, lower one used`]);
        }
      } else {
        out.push(['SSIM', ssim.unavailable || 'Not available']);
      }
    }
    out.push(['Exact decoded pixels', `${num(s.exactPixelPct, 3)}%${s.hasAlpha ? ' (alpha 0 in both counts as equal)' : ''}`]);
    out.push(['Colour shift over 32 px blocks', `${num(s.colourShift, 4)} of 255`]);
    out.push(['Mean RGB error', `${num(s.meanAbsError, 4)} of 255`]);
    out.push(['Maximum RGB error', `${num(s.maxError, 1)} of 255`]);
    out.push(['RMSE', num(s.rmse, 4)]);
    out.push(['PSNR', s.psnrInfinite ? 'Infinite (no RGB error)' : `${num(s.psnr, 2)} dB`]);
    out.push([`Changed pixels above ${s.changedTolerance}/255`, `${num(s.changedPct, 3)}%`]);
    out.push(['Alpha changes', s.hasAlpha
      ? `${s.alphaChangedPixels} pixels, largest ${s.alphaMaxDiff}`
      : 'No transparency']);
    out.push(['RGB statistics on', s.rgbPolicy]);
    out.push(['Decoded size', `${a.width} × ${a.height} px, sRGB`]);
    const t = a.timings || {};
    const ms = (o, k) => (o && o[k] !== undefined ? `${Math.round(o[k])} ms` : null);
    const timing = [
      ['decode', ms(t.preview, 'decode')], ['statistics', ms(t.preview, 'stats')],
      ['preview SSIMULACRA 2', a.full && t.preview && a.preview ? ms(t.preview, 'ssimulacra2') : null],
      ['map', ms(t.preview, 'diff')],
      ['full SSIMULACRA 2', ms(t.full, 'ssimulacra2') || (a.full ? ms(t.preview, 'ssimulacra2') : null)],
      ['full SSIM', ms(t.full, 'ssim') || (a.full ? ms(t.preview, 'ssim') : null)],
    ].filter(([, v]) => v).map(([k, v]) => `${k} ${v}`);
    if (timing.length) out.push(['Timing', timing.join(' · ')]);
    for (const w of a.warnings || []) out.push(['Warning', w]);
  }
  if (blob) {
    const digest = blob.sha256 ? `SHA-256 ${blob.sha256.slice(0, 16)}…` : 'SHA-256 pending';
    out.push(['Candidate', `generation ${blob.generation}, ${blob.size} bytes, ${digest}`]);
  }
  return out;
}

export function renderStatsPanel(fileItem) {
  if (!fileItem) return;
  renderSizes(fileItem);
  list.replaceChildren(...rows(fileItem).flatMap(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    return [dt, dd];
  }));
}
