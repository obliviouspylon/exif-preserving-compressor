// ---------------------------------
// CORE VIEW CONTROLLER
// Views: 'upload' | 'wizard' | 'summary' | 'gallery' (Immich library) |
// 'replace' (photos prepared for Immich).
// ---------------------------------
import { state } from './state.js';
import { views, completionToast } from './dom.js';
import { resetZoom } from './viewport.js';
import { clearImages } from './comparison.js';
import { renderWizardItem } from './wizard.js';
import { renderFilmstrip } from './filmstrip.js';
import { renderSummary } from './summary.js';

export function switchView(viewName) {
  state.currentView = viewName;
  document.body.dataset.view = viewName; // app.css sizes the page by view
  Object.keys(views).forEach(key => {
    if (key === viewName) {
      views[key].classList.add('active');
    } else {
      views[key].classList.remove('active');
    }
  });

  // Clear preview src to free memory on view exit
  if (viewName !== 'wizard') {
    clearImages();
    if (completionToast) {
      completionToast.classList.remove('show');
    }
  }

  // View specific triggers
  if (viewName === 'wizard') {
    resetZoom();
    renderWizardItem();
    renderFilmstrip();
    // Open the hotkey panel by default
    // Delay opening slightly to avoid immediately closing due to event bubbling of the click that triggered the view switch
    setTimeout(() => {
      document.getElementById('hotkeys-drawer').classList.add('open');
    }, 50);
  } else if (viewName === 'summary') {
    renderSummary();
    // Close the hotkey panel
    document.getElementById('hotkeys-drawer').classList.remove('open');
  } else {
    // Close the hotkey panel
    document.getElementById('hotkeys-drawer').classList.remove('open');
  }
}
