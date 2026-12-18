// ---------------------------------
// COMPARISON MODES: SIDE BY SIDE, SLIDER, DIFFERENCE
// ---------------------------------
// The mode only changes which panes are shown. It never starts an encode and
// never changes the candidate or the decision (spec 1.1 and 1.2).
//
// Side by side uses the two existing panes. Slider and Difference share one
// pane, #viewport-single, with the original as the base layer and the
// candidate above it. Until V03 the slider divider is fixed at 50%, and until
// V05 Difference shows the candidate; the pane says so.
import { comparisonContainer, imgOriginal, imgCompressed, sizeOriginal, sizeCompressed } from './dom.js';
import { renderViewport } from './viewport.js';

export const MODES = ['side', 'slider', 'difference'];
const STORAGE_KEY = 'compressor-comparison-mode';

const viewportLeft = document.getElementById('viewport-left');
const viewportRight = document.getElementById('viewport-right');
const viewportSingle = document.getElementById('viewport-single');
const singleOriginal = document.getElementById('img-single-original');
const singleCompressed = document.getElementById('img-single-compressed');
const modeNotice = document.getElementById('comparison-mode-notice');
const modeButtons = [...document.querySelectorAll('#comparison-mode-group [data-mode]')];

const NOTICES = {
  slider: 'Slider preview: the divider is fixed at 50%. Dragging it comes in a later update.',
  difference: 'The difference map is not built yet. This view shows the compressed image.',
};

let currentMode = readStoredMode();

function readStoredMode() {
  const stored = localStorage.getItem(STORAGE_KEY);
  return MODES.includes(stored) ? stored : 'side';
}

export function getComparisonMode() {
  return currentMode;
}

export function setComparisonMode(mode) {
  if (!MODES.includes(mode)) return;
  currentMode = mode;
  localStorage.setItem(STORAGE_KEY, mode);
  applyMode();
}

function applyMode() {
  const single = currentMode !== 'side';
  comparisonContainer.classList.toggle('mode-side', !single);
  comparisonContainer.classList.toggle('mode-single', single);
  comparisonContainer.dataset.mode = currentMode;
  viewportSingle.dataset.mode = currentMode;

  modeButtons.forEach(btn => {
    const active = btn.dataset.mode === currentMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  // The size badges move with the mode, so the code that writes them keeps
  // working unchanged.
  if (single) {
    viewportSingle.append(sizeOriginal, sizeCompressed);
    sizeOriginal.classList.add('at-left');
  } else {
    viewportLeft.append(sizeOriginal);
    viewportRight.append(sizeCompressed);
    sizeOriginal.classList.remove('at-left');
  }

  modeNotice.textContent = NOTICES[currentMode] || '';
  modeNotice.hidden = !NOTICES[currentMode];
  renderViewport();
}

modeButtons.forEach(btn => btn.addEventListener('click', () => setComparisonMode(btn.dataset.mode)));

// Every pane shows the same two images. These setters keep their sources in
// step; the single pane uses its own <img> elements.
export function setOriginalSrc(url) {
  imgOriginal.src = url;
  singleOriginal.src = url;
}

export function setCandidateSrc(url) {
  imgCompressed.src = url;
  singleCompressed.src = url;
}

// A 1×1 transparent GIF releases the decoded images without a broken-image
// icon.
const SPACER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
export function clearImages() {
  setOriginalSrc(SPACER);
  setCandidateSrc(SPACER);
}

applyMode();
