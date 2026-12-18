// ---------------------------------
// DIFFERENCE MAP VIEW (spec 1.4 and 1.7.2)
// ---------------------------------
// The analysis worker computes the raw difference D (0 to 255 per pixel)
// once per candidate. This module only maps D through a 256-entry lookup
// table for the chosen gain and draws it on a canvas in the single pane, so
// a gain change never re-encodes, never decodes again and never changes a
// score. The canvas shares the pane's pan and zoom through viewport.js.
import { state } from './state.js';
import { comparisonContainer } from './dom.js';
import { getComparisonMode } from './comparison.js';
import { GAINS, gainLut } from './difference.js';

const STORAGE_KEY = 'compressor-difference-gain';
const DEFAULT_GAIN = 8;

const pane = document.getElementById('viewport-single');
const canvas = document.getElementById('diff-canvas');
const ctx = canvas.getContext('2d');
const notice = document.getElementById('comparison-mode-notice');
const legend = document.getElementById('diff-legend');
const legendText = document.getElementById('diff-legend-text');
const candidateLabel = document.getElementById('single-candidate-label');
const gainButtons = [...document.querySelectorAll('#gain-group [data-gain]')];
const showOriginalBtn = document.getElementById('diff-show-original');

let gain = readStoredGain();
let drawn = { data: null, gain: 0 }; // what the canvas shows now

function readStoredGain() {
  const v = Number(localStorage.getItem(STORAGE_KEY));
  return GAINS.includes(v) ? v : DEFAULT_GAIN;
}

export function getGain() {
  return gain;
}

export function setGain(value) {
  if (!GAINS.includes(value)) return;
  gain = value;
  localStorage.setItem(STORAGE_KEY, String(value));
  render();
}

function currentAnalysis() {
  const fileItem = state.files[state.currentIndex];
  return fileItem ? fileItem.analysis : null;
}

function draw(diff) {
  if (drawn.data === diff.data && drawn.gain === gain) return;
  const t0 = performance.now();
  if (canvas.width !== diff.width || canvas.height !== diff.height) {
    canvas.width = diff.width;
    canvas.height = diff.height;
  }
  const lut = gainLut(gain);
  // One 32-bit write per pixel: grey value in R, G and B, alpha 255.
  const pixels32 = new Uint32Array(diff.width * diff.height);
  const grey32 = new Uint32Array(256);
  const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  for (let v = 0; v < 256; v++) {
    const g = lut[v];
    grey32[v] = littleEndian
      ? ((255 << 24) | (g << 16) | (g << 8) | g) >>> 0
      : ((g << 24) | (g << 16) | (g << 8) | 255) >>> 0;
  }
  const d = diff.data;
  for (let i = 0; i < d.length; i++) pixels32[i] = grey32[d[i]];
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels32.buffer), diff.width, diff.height), 0, 0);
  drawn = { data: diff.data, gain };
  pane.dataset.diffDrawMs = (performance.now() - t0).toFixed(1);
}

function clearCanvas() {
  if (!drawn.data) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawn = { data: null, gain: 0 };
}

function setNotice(text) {
  notice.textContent = text || '';
  notice.hidden = !text;
}

export function render() {
  gainButtons.forEach(btn => {
    const active = Number(btn.dataset.gain) === gain;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (getComparisonMode() !== 'difference') {
    candidateLabel.textContent = 'Compressed';
    legend.hidden = true;
    delete pane.dataset.diffKey;
    return;
  }

  candidateLabel.textContent = `Absolute RGB difference | ${gain}×`;
  const saturation = Math.ceil(255 / gain);
  legendText.textContent = gain === 1
    ? 'Black: no difference. White: raw difference of 255.'
    : `Black: no difference. White: raw difference of ${saturation} or more at ${gain}×.`;

  const a = currentAnalysis();
  if (a && a.diff) {
    draw(a.diff);
    pane.dataset.diffKey = a.key;
    pane.dataset.diffGain = String(gain);
    legend.hidden = false;
    // A coherent previous map stays visible while the new candidate is
    // encoded, labelled as such (spec 1.7.1).
    setNotice(a.stale ? 'Updating the difference map for the new quality…' : '');
    return;
  }

  clearCanvas();
  delete pane.dataset.diffKey;
  legend.hidden = true;
  if (a && a.status === 'unavailable') {
    setNotice(`No difference map: ${a.reason}`);
  } else if (a && a.status === 'error') {
    setNotice(`Difference map failed: ${a.reason}`);
  } else {
    setNotice('Calculating the difference map…');
  }
}

// Draw at 100% and above with nearest-neighbour pixels.
function updateSmoothing() {
  canvas.classList.toggle('pixelated', Number(comparisonContainer.dataset.scale) >= 1);
}
new MutationObserver(updateSmoothing).observe(comparisonContainer, { attributes: true, attributeFilter: ['data-scale'] });

gainButtons.forEach(btn => btn.addEventListener('click', () => setGain(Number(btn.dataset.gain))));

showOriginalBtn.addEventListener('click', () => {
  const on = !pane.classList.contains('show-original');
  pane.classList.toggle('show-original', on);
  showOriginalBtn.setAttribute('aria-pressed', String(on));
  showOriginalBtn.classList.toggle('active', on);
});

// wizard.js calls render() whenever the image on screen or its analysis
// changes.
comparisonContainer.addEventListener('comparisonmodechange', render);

render();
updateSmoothing();
