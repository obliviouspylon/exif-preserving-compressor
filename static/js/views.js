// ---------------------------------
// CORE VIEW CONTROLLER
// ---------------------------------
import { state } from './state.js';
import { views, imgOriginal, imgCompressed, completionToast } from './dom.js';
import { resetZoom } from './zoom.js';
import { renderWizardItem } from './wizard.js';
import { renderFilmstrip } from './filmstrip.js';
import { renderSummary } from './summary.js';

export function switchView(viewName) {
  state.currentView = viewName;
  Object.keys(views).forEach(key => {
    if (key === viewName) {
      views[key].classList.add('active');
    } else {
      views[key].classList.remove('active');
    }
  });

  // Clear preview src to free memory on view exit
  if (viewName !== 'wizard') {
    const spacerGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    imgOriginal.src = spacerGif;
    imgCompressed.src = spacerGif;
    if (completionToast) {
      completionToast.classList.remove('show');
    }
  }

  // View specific triggers
  if (viewName === 'wizard') {
    resetZoom();
    renderWizardItem();
    renderFilmstrip();
    // Show hotkey panel & open it by default
    document.getElementById('hotkeys-toggle').style.display = 'flex';
    // Delay opening slightly to avoid immediately closing due to event bubbling of the click that triggered the view switch
    setTimeout(() => {
      document.getElementById('hotkeys-drawer').classList.add('open');
    }, 50);
  } else if (viewName === 'summary') {
    renderSummary();
    // Hide hotkey panel
    document.getElementById('hotkeys-toggle').style.display = 'none';
    document.getElementById('hotkeys-drawer').classList.remove('open');
  } else {
    // Hide hotkey panel in other views (like upload view)
    document.getElementById('hotkeys-toggle').style.display = 'none';
    document.getElementById('hotkeys-drawer').classList.remove('open');
  }
}
