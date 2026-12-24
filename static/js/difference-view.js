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
import { visibleRect } from './viewport.js';

const STORAGE_KEY = 'compressor-difference-gain';
const DEFAULT_GAIN = 8;
const TILE = 512; // image pixels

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
let drawn = { data: null, gain: 0 }; // the map on the canvas, and which tiles of it are drawn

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

// The canvas is as large as the image, but only tiles in view are drawn, so a
// gain change on a large photo costs what the screen shows.
function draw(diff) {
  if (drawn.data !== diff.data || drawn.gain !== gain) {
    if (canvas.width !== diff.width || canvas.height !== diff.height) {
      canvas.width = diff.width;
      canvas.height = diff.height;
    }
    const across = Math.ceil(diff.width / TILE);
    const down = Math.ceil(diff.height / TILE);
    drawn = { data: diff.data, gain, width: diff.width, height: diff.height, across, done: new Uint8Array(across * down), grey: grey32(gain) };
  }
  drawVisible();
}

// Draws the tiles in view that are missing. While the image or the pane has no
// size yet, nothing shows, and a 'viewportchange' follows once they have one.
function drawVisible() {
  if (!drawn.data) return;
  const { width, height, across, done } = drawn;
  const r = visibleRect(pane);
  if (!r) return;
  const t0 = performance.now();
  const firstX = Math.max(0, Math.floor(r.left / TILE));
  const firstY = Math.max(0, Math.floor(r.top / TILE));
  const endX = Math.min(across, Math.ceil(r.right / TILE));
  const endY = Math.min(done.length / across, Math.ceil(r.bottom / TILE));
  let count = 0;
  for (let ty = firstY; ty < endY; ty++) {
    // Missing tiles next to each other are drawn in one go.
    for (let tx = firstX; tx < endX; tx++) {
      if (done[ty * across + tx]) continue;
      let end = tx;
      while (end < endX && !done[ty * across + end]) done[ty * across + end++] = 1;
      drawPart(tx * TILE, ty * TILE, Math.min(end * TILE, width), Math.min((ty + 1) * TILE, height));
      count += end - tx;
      tx = end;
    }
  }
  if (!count) return;
  pane.dataset.diffTiles = `${count}/${done.length}`;
  pane.dataset.diffDrawMs = (performance.now() - t0).toFixed(1);
}

function drawPart(left, top, right, bottom) {
  const { data, width, grey } = drawn;
  const w = right - left;
  const pixels = new Uint32Array(w * (bottom - top));
  let o = 0;
  for (let y = top; y < bottom; y++) {
    for (let i = y * width + left, end = i + w; i < end; i++) pixels[o++] = grey[data[i]];
  }
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), w, bottom - top), left, top);
}

// One 32-bit value per raw difference: grey in R, G and B, alpha 255.
function grey32(gain) {
  const bytes = new Uint8ClampedArray(256 * 4);
  gainLut(gain).forEach((g, v) => bytes.set([g, g, g, 255], v * 4));
  return new Uint32Array(bytes.buffer);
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
comparisonContainer.addEventListener('viewportchange', () => {
  updateSmoothing();
  if (getComparisonMode() === 'difference') drawVisible();
});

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
