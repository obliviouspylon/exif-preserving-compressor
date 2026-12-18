// ---------------------------------
// SYNCED ZOOM & PAN CONTROL SYSTEM
// ---------------------------------
import { state } from './state.js';
import { comparisonContainer, wrapperLeft, wrapperRight, zoomValLabel } from './dom.js';

export function resetZoom() {
  state.zoom.scale = 1.0;
  state.zoom.panX = 0;
  state.zoom.panY = 0;
  state.zoom.currentPanX = 0;
  state.zoom.currentPanY = 0;
  applyTransform();
}

let transformPending = false;
function applyTransform() {
  if (transformPending) return;
  transformPending = true;
  requestAnimationFrame(() => {
    const transformStr = `translate(${state.zoom.currentPanX}px, ${state.zoom.currentPanY}px) scale(${state.zoom.scale})`;
    wrapperLeft.style.transform = transformStr;
    wrapperRight.style.transform = transformStr;
    zoomValLabel.textContent = `${Math.round(state.zoom.scale * 100)}%`;
    transformPending = false;
  });
}

// Pointer events for panning
comparisonContainer.addEventListener('pointerdown', e => {
  state.zoom.isDragging = true;
  state.zoom.startX = e.clientX;
  state.zoom.startY = e.clientY;
  state.zoom.panX = state.zoom.currentPanX;
  state.zoom.panY = state.zoom.currentPanY;
  comparisonContainer.style.cursor = 'grabbing';
  e.preventDefault();
});

window.addEventListener('pointermove', e => {
  if (!state.zoom.isDragging) return;
  const dx = e.clientX - state.zoom.startX;
  const dy = e.clientY - state.zoom.startY;
  state.zoom.currentPanX = state.zoom.panX + dx;
  state.zoom.currentPanY = state.zoom.panY + dy;
  applyTransform();
});

window.addEventListener('pointerup', () => {
  if (state.zoom.isDragging) {
    state.zoom.isDragging = false;
    comparisonContainer.style.cursor = 'grab';
  }
});

// Mouse wheel zoom
comparisonContainer.addEventListener('wheel', e => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.15 : 0.85;

  // Zoom relative to the mouse position over the hovered viewport
  const viewport = e.target.closest('.viewport');
  if (viewport) {
    zoomAdjust(factor, e.clientX, e.clientY, viewport);
  } else {
    zoomAdjust(factor);
  }
}, { passive: false });

// Double-click resets zoom/pan
comparisonContainer.addEventListener('dblclick', () => {
  resetZoom();
});

function zoomAdjust(factor, clientX, clientY, viewport) {
  let newScale = state.zoom.scale * factor;
  if (newScale < 1.0) {
    resetZoom();
    return;
  }
  if (newScale > 12.0) newScale = 12.0;

  const oldScale = state.zoom.scale;
  state.zoom.scale = newScale;

  let dx = 0;
  let dy = 0;

  if (clientX !== undefined && clientY !== undefined && viewport) {
    const rect = viewport.getBoundingClientRect();
    const mouseX = clientX - rect.left;
    const mouseY = clientY - rect.top;
    dx = mouseX - rect.width / 2;
    dy = mouseY - rect.height / 2;
  }

  // Calculate new pan coordinates to keep the cursor anchor point stationary on screen
  state.zoom.currentPanX = dx - (dx - state.zoom.currentPanX) * (newScale / oldScale);
  state.zoom.currentPanY = dy - (dy - state.zoom.currentPanY) * (newScale / oldScale);
  state.zoom.panX = state.zoom.currentPanX;
  state.zoom.panY = state.zoom.currentPanY;

  applyTransform();
}

// Zoom Toolbar buttons
document.getElementById('zoom-in-btn').addEventListener('click', () => zoomAdjust(1.25));
document.getElementById('zoom-out-btn').addEventListener('click', () => zoomAdjust(0.8));
document.getElementById('zoom-reset-btn').addEventListener('click', () => resetZoom());
