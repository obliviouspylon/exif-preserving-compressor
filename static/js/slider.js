// ---------------------------------
// BEFORE/AFTER SLIDER (spec 1.3)
// ---------------------------------
// The split is the share of the single pane, from the left, that shows the
// original: 0 shows all candidate, 100 all original. It lives in viewport
// coordinates, so pan and zoom do not move it, and moving it never changes
// pan, zoom, the candidate or the decision.
//
// Two controls set it: dragging the divider (pointer capture, so the image
// does not pan) and the range input "Original image reveal", which gives
// keyboard arrows, Home and End. The Center button resets it to 50.
const STORAGE_KEY = 'compressor-slider-split';

const pane = document.getElementById('viewport-single');
const divider = pane.querySelector('.split-divider');
const range = document.getElementById('split-range');
const valueOut = document.getElementById('split-value');
const centerBtn = document.getElementById('split-center-btn');

let split = readStoredSplit();
let frame = 0;

function readStoredSplit() {
  const v = Number(localStorage.getItem(STORAGE_KEY));
  return localStorage.getItem(STORAGE_KEY) !== null && v >= 0 && v <= 100 ? v : 50;
}

export function getSplit() {
  return split;
}

export function setSplit(value, { persist = true } = {}) {
  split = Math.min(100, Math.max(0, Math.round(value * 10) / 10));
  if (persist) localStorage.setItem(STORAGE_KEY, String(split));
  // The value is current at once; the style is written once per frame.
  pane.dataset.split = String(split);
  if (!frame) {
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }
}

function render() {
  pane.style.setProperty('--split', `${split}%`);
  pane.dataset.split = String(split);
  const rounded = Math.round(split);
  range.value = String(rounded);
  range.setAttribute('aria-valuetext', `${rounded}% original`);
  valueOut.textContent = `${rounded}%`;
}

// Pointer x as a share of the pane's padding box.
function splitFromPointer(e) {
  const rect = pane.getBoundingClientRect();
  const left = rect.left + pane.clientLeft;
  return ((e.clientX - left) / pane.clientWidth) * 100;
}

divider.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  divider.setPointerCapture(e.pointerId);
  divider.classList.add('dragging');
  setSplit(splitFromPointer(e), { persist: false });
});

divider.addEventListener('pointermove', e => {
  if (!divider.hasPointerCapture(e.pointerId)) return;
  setSplit(splitFromPointer(e), { persist: false });
});

function endDrag(e) {
  if (!divider.hasPointerCapture(e.pointerId)) return;
  divider.releasePointerCapture(e.pointerId);
  divider.classList.remove('dragging');
  setSplit(split);
}
divider.addEventListener('pointerup', endDrag);
divider.addEventListener('pointercancel', endDrag);

range.addEventListener('input', () => setSplit(Number(range.value)));
centerBtn.addEventListener('click', () => setSplit(50));

render();
