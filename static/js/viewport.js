// ---------------------------------
// SHARED VIEWPORT: ZOOM AND PAN FOR EVERY COMPARISON MODE
// ---------------------------------
// One viewport state per current image. Every pane, in every comparison
// mode, derives its transform from it, so switching mode, layout or window
// size keeps the same point of the image in the middle of the view.
//
// Canonical values:
//   centerX, centerY  image pixel shown at the middle of each pane
//   rel               zoom relative to the fitted size; 1 means fitted
// Derived per pane:
//   fit               scale at which the image fits the pane, at most 1
//   scale             rel * fit, screen pixels per image pixel; 1 is 100%
//
// When a pane changes size, rel and the centre stay the same and fit is
// recomputed (spec 1.2). The zoom label shows scale, so 100% means one image
// pixel per CSS pixel.
import { comparisonContainer, zoomValLabel, imgOriginal, imgCompressed } from './dom.js';

const FIT_MARGIN = 0.9; // the fitted image fills 90% of the pane, as before V02
const MAX_SCALE = 32;   // 3200%
const BUTTON_STEP = 1.25;
const WHEEL_STEP = 1.15;

const view = {
  imageW: 0,
  imageH: 0,
  centerX: 0,
  centerY: 0,
  rel: 1,
  fileKey: null,
};

// Panes that show the image. Only visible panes take part in rendering.
const panes = () => [...comparisonContainer.querySelectorAll('.viewport')]
  .filter(p => p.offsetParent !== null && p.clientWidth > 0 && p.clientHeight > 0);

function fitFor(pane) {
  if (!view.imageW || !view.imageH) return 1;
  const fit = Math.min(
    (pane.clientWidth * FIT_MARGIN) / view.imageW,
    (pane.clientHeight * FIT_MARGIN) / view.imageH,
  );
  return Math.min(1, fit);
}

// The pane used for the zoom label and for limits. All visible panes have the
// same size in every mode, so the first one stands for all.
function referencePane() {
  return panes()[0] || null;
}

function clampView() {
  const pane = referencePane();
  const fit = pane ? fitFor(pane) : 1;
  const maxRel = Math.max(1, MAX_SCALE / fit);
  view.rel = Math.min(Math.max(view.rel, 1), maxRel);
  // At the fitted size the whole image is visible, so it stays centred.
  if (view.rel <= 1) {
    view.centerX = view.imageW / 2;
    view.centerY = view.imageH / 2;
    return;
  }
  view.centerX = Math.min(Math.max(view.centerX, 0), view.imageW);
  view.centerY = Math.min(Math.max(view.centerY, 0), view.imageH);
}

let renderPending = false;
export function renderViewport() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    renderNow();
  });
}

function renderNow() {
  clampView();
  const ready = view.imageW > 0 && view.imageH > 0;
  let labelScale = 1;
  panes().forEach((pane, i) => {
    const scale = view.rel * fitFor(pane);
    if (i === 0) labelScale = scale;
    const tx = pane.clientWidth / 2 - view.centerX * scale;
    const ty = pane.clientHeight / 2 - view.centerY * scale;
    pane.querySelectorAll('.image-wrapper').forEach(wrapper => {
      wrapper.style.visibility = ready ? 'visible' : 'hidden';
      wrapper.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    });
  });
  zoomValLabel.textContent = `${Math.round(labelScale * 100)}%`;
  // The accessible name has to contain the visible text.
  zoomValLabel.setAttribute('aria-label', `${zoomValLabel.textContent}, zoom level. Activate to show at 100%`);

  // Test and debugging hooks. They describe state and change nothing.
  const d = comparisonContainer.dataset;
  d.scale = labelScale.toFixed(6);
  d.rel = view.rel.toFixed(6);
  d.centerX = view.centerX.toFixed(3);
  d.centerY = view.centerY.toFixed(3);
  // Listeners run now, so what they draw shows in the same frame.
  comparisonContainer.dispatchEvent(new CustomEvent('viewportchange'));
}

// The part of the image a pane shows, in image pixels, with a small margin
// for smoothing at the edges. Null when the image or the pane has no size.
export function visibleRect(pane) {
  if (!view.imageW || !view.imageH || !pane.clientWidth || !pane.clientHeight) return null;
  const scale = view.rel * fitFor(pane);
  const halfW = (pane.clientWidth / 2 + 8) / scale;
  const halfH = (pane.clientHeight / 2 + 8) / scale;
  return { left: view.centerX - halfW, top: view.centerY - halfH, right: view.centerX + halfW, bottom: view.centerY + halfH };
}

// Size every image element to the image's displayed size, so one transform
// maps image pixels to screen pixels for each layer.
function sizeImages() {
  comparisonContainer.querySelectorAll('.image-wrapper img, .image-wrapper canvas').forEach(img => {
    img.style.width = `${view.imageW}px`;
    img.style.height = `${view.imageH}px`;
  });
}

// Fit the whole image and centre it.
export function fitView() {
  view.rel = 1;
  view.centerX = view.imageW / 2;
  view.centerY = view.imageH / 2;
  renderViewport();
}

// Kept for callers that used the pre-V02 name.
export const resetZoom = fitView;

// Called when the wizard shows a file. A different file starts fitted; the
// same file keeps its zoom and pan.
export function showFile(fileKey) {
  if (view.fileKey === fileKey) return;
  view.fileKey = fileKey;
  view.imageW = 0;
  view.imageH = 0;
  fitView();
}

// The original's decoded size defines the image coordinates. The browser
// reports it after EXIF orientation. The candidate is used only until the
// original has loaded.
function adoptImageSize(img) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!img.src || img.src.startsWith('data:') || !w || !h) return;
  if (img !== imgOriginal && view.imageW) return;
  if (w === view.imageW && h === view.imageH) return;
  const first = !view.imageW;
  view.imageW = w;
  view.imageH = h;
  sizeImages();
  if (first) fitView(); else renderViewport();
}

[imgOriginal, imgCompressed].forEach(img => img.addEventListener('load', () => adoptImageSize(img)));

export function zoomBy(factor, anchor) {
  const pane = anchor?.pane || referencePane();
  if (!pane) return;
  const oldScale = view.rel * fitFor(pane);
  view.rel *= factor;
  clampView();
  const newScale = view.rel * fitFor(pane);
  if (anchor) {
    // Keep the image point under the pointer where it is on screen.
    // Image layers are positioned inside the pane's border, so measure from
    // the padding edge.
    const rect = pane.getBoundingClientRect();
    const ox = anchor.clientX - (rect.left + pane.clientLeft) - pane.clientWidth / 2;
    const oy = anchor.clientY - (rect.top + pane.clientTop) - pane.clientHeight / 2;
    const px = view.centerX + ox / oldScale;
    const py = view.centerY + oy / oldScale;
    view.centerX = px - ox / newScale;
    view.centerY = py - oy / newScale;
  }
  renderViewport();
}

// Show the image at one image pixel per CSS pixel, keeping the centre.
export function zoomToActualSize() {
  const pane = referencePane();
  if (!pane) return;
  view.rel = 1 / fitFor(pane);
  renderViewport();
}

// Panning: drag anywhere in the comparison area moves the shared centre.
let drag = null;
comparisonContainer.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  if (e.target.closest('[data-no-pan]')) return;
  const pane = e.target.closest('.viewport');
  if (!pane) return;
  drag = {
    x: e.clientX,
    y: e.clientY,
    centerX: view.centerX,
    centerY: view.centerY,
    scale: view.rel * fitFor(pane),
  };
  comparisonContainer.style.cursor = 'grabbing';
  e.preventDefault();
});

window.addEventListener('pointermove', e => {
  if (!drag) return;
  view.centerX = drag.centerX - (e.clientX - drag.x) / drag.scale;
  view.centerY = drag.centerY - (e.clientY - drag.y) / drag.scale;
  renderViewport();
});

window.addEventListener('pointerup', () => {
  if (!drag) return;
  drag = null;
  comparisonContainer.style.cursor = 'grab';
});

comparisonContainer.addEventListener('wheel', e => {
  const pane = e.target.closest('.viewport');
  if (!pane) return;
  e.preventDefault();
  const factor = e.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP;
  zoomBy(factor, { pane, clientX: e.clientX, clientY: e.clientY });
}, { passive: false });

comparisonContainer.addEventListener('dblclick', e => {
  if (e.target.closest('[data-no-pan]')) return;
  fitView();
});

// Pane sizes change with the window, the Width and Layout toggles, the
// comparison mode and the container's resize handle. The canonical state
// does not change, so a re-render keeps the same focal point.
new ResizeObserver(() => renderViewport()).observe(comparisonContainer);
comparisonContainer.querySelectorAll('.viewport').forEach(p => new ResizeObserver(() => renderViewport()).observe(p));

document.getElementById('zoom-in-btn').addEventListener('click', () => zoomBy(BUTTON_STEP));
document.getElementById('zoom-out-btn').addEventListener('click', () => zoomBy(1 / BUTTON_STEP));
document.getElementById('zoom-fit-btn').addEventListener('click', () => fitView());
zoomValLabel.addEventListener('click', () => zoomToActualSize());
