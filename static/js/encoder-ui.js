// ---------------------------------
// MOZJPEG CHECKBOX
// ---------------------------------
// One choice for the photo on screen and every photo without a decision. New
// photos start with it. Changing it discards those photos' candidates and
// optimizer results, because they describe other bytes. A photo accepted
// earlier keeps its file and its encoder.
import { state } from './state.js';
import { outputType } from './output-format.js';
import { saveEncoder, qualityCap } from './jpeg/encoder.js';
import { resetCandidate, renderWizardItem } from './wizard.js';
import { dropOptimization } from './optimizer-ui.js';
import { allowAbove85 } from './dom.js';
import { renderFilmstrip } from './filmstrip.js';

const row = document.getElementById('mozjpeg-row');
const box = document.getElementById('use-mozjpeg');

// Called by the wizard for the image on screen.
export function renderEncoder(fileItem) {
  row.hidden = outputType(fileItem) !== 'image/jpeg';
  box.checked = fileItem.jpegEncoder === 'mozjpeg';
}

box.addEventListener('change', () => {
  const encoder = box.checked ? 'mozjpeg' : 'browser';
  state.jpegEncoder = encoder;
  saveEncoder(encoder);
  const shown = state.files[state.currentIndex];
  for (const f of state.files) {
    if (f !== shown && f.decision !== 'pending') continue;
    if ((f.jpegEncoder || 'browser') === encoder) continue;
    f.jpegEncoder = encoder;
    if (outputType(f) !== 'image/jpeg') continue;
    dropOptimization(f);
    resetCandidate(f);
    if (!allowAbove85.checked) f.quality = Math.min(f.quality, qualityCap(f));
  }
  renderFilmstrip();
  if (shown) renderWizardItem();
});
