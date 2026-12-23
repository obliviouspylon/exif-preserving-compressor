// ---------------------------------
// WIZARD FILMSTRIP NAVIGATION AND COMPLETION TOAST
// ---------------------------------
import { state, ui } from './state.js';
import {
  filmstripPending, filmstripAccepted, acceptAllOptimalBtn, completeWizardBtn,
  completionToast, toastCloseBtn
} from './dom.js';
import { renderWizardItem, onCompleteWizard } from './wizard.js';
import { removeFiles } from './upload.js';
import { dropOptimization } from './optimizer-ui.js';
import { switchView } from './views.js';
import { immich } from './immich/client.js';
import { openLibrary } from './immich/connection-ui.js';
import { approvalChanged } from './approval.js';
import { queueState, QUEUE_STATES } from './optimizer/batch.js';

const acceptedLabel = document.getElementById('accepted-label');
const showAllBtn = document.getElementById('accepted-show-all-btn');

function initFilmstripDOM() {
  state.files.forEach((fileItem, idx) => {
    if (fileItem.filmstripDom) return;

    // A button, so the keyboard can reach each thumbnail.
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'filmstrip-item';
    item.dataset.index = idx;
    item.title = fileItem.name;

    // Tiny preview image
    const img = document.createElement('img');
    img.src = fileItem.thumbnail || fileItem.originalUrl;
    img.alt = ''; // The button carries the name.
    item.appendChild(img);

    // Add choice badge overlay placeholder
    const badge = document.createElement('div');
    badge.className = 'filmstrip-item-badge';
    badge.style.display = 'none';
    item.appendChild(badge);

    item.addEventListener('click', () => {
      const currentIdx = state.files.indexOf(fileItem);
      if (currentIdx !== -1) {
        state.currentIndex = currentIdx;
        renderWizardItem();
      }
    });

    // Beside the thumbnail, because a button cannot hold another one.
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'filmstrip-remove';
    remove.title = 'Remove from this batch';
    remove.setAttribute('aria-label', `Remove ${fileItem.name} from this batch`);
    remove.innerHTML = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>';
    remove.addEventListener('click', () => removePhoto(fileItem));

    const cell = document.createElement('div');
    cell.className = 'filmstrip-cell';
    cell.append(item, remove);

    fileItem.filmstripDom = cell;
    fileItem.filmstripItemDom = item;
    fileItem.filmstripBadgeDom = badge;
  });
}

// Takes a photo out of the batch, reviewed or not. The file itself
// and Immich are not touched, so it can be added again.
function removePhoto(fileItem) {
  const index = state.files.indexOf(fileItem);
  if (index === -1) return;
  const strip = fileItem.filmstripDom.parentElement;
  const place = [...strip.children].indexOf(fileItem.filmstripDom);
  const wasShown = index === state.currentIndex;
  dropOptimization(fileItem);
  if (fileItem.decision !== 'pending') {
    // Its approval goes too, with a copy prepared for Immich.
    fileItem.decision = 'pending';
    fileItem.evidence = null;
    approvalChanged(fileItem);
  }
  removeFiles(f => f === fileItem);
  if (!state.files.length) {
    if (immich.connected) openLibrary();
    else switchView('upload');
    return;
  }
  if (wasShown) {
    // The next photo to review, or else the one that took its place.
    const next = state.files.findIndex((f, i) => i >= index && f.decision === 'pending');
    const any = next === -1 ? state.files.findIndex(f => f.decision === 'pending') : next;
    state.currentIndex = any === -1 ? Math.min(index, state.files.length - 1) : any;
  }
  renderWizardItem();
  renderFilmstrip();
  const target = strip.querySelectorAll('.filmstrip-remove');
  if (target.length) target[Math.min(place, target.length - 1)].focus();
  else completeWizardBtn.focus();
}

// Called after every filmstrip render, so the batch summary (O05) follows
// decisions made anywhere.
const afterRender = [];
export function onFilmstripRender(fn) {
  afterRender.push(fn);
}

export function renderFilmstrip() {
  try {
    renderFilmstripItems();
  } finally {
    for (const fn of afterRender) fn();
  }
}

function renderFilmstripItems() {
  // Also for photos added after the first visit. It skips the ones it has.
  initFilmstripDOM();

  let pendingCount = 0;
  let acceptedCount = 0;

  state.files.forEach((fileItem, idx) => {
    const cell = fileItem.filmstripDom;
    const item = fileItem.filmstripItemDom;
    if (!cell) return;

    // Ensure index dataset is updated if files are spliced
    item.dataset.index = idx;

    // Update active class
    if (idx === state.currentIndex) {
      item.classList.add('active');
      item.setAttribute('aria-current', 'true');
    } else {
      item.classList.remove('active');
      item.removeAttribute('aria-current');
    }
    const decisionText = fileItem.decision === 'accepted_original' ? ', original accepted'
      : fileItem.decision === 'accepted_compressed' ? ', compressed accepted'
        : fileItem.decision === 'accepted_metadata' ? ', original with metadata changes accepted' : '';
    // Phase 2 O05: the optimizer state of a pending image.
    const optState = fileItem.decision === 'pending' ? queueState(fileItem) : null;
    const optText = optState && optState !== 'not-optimized' ? `, optimizer: ${QUEUE_STATES[optState]}` : '';
    if (optText) item.dataset.optState = optState; else delete item.dataset.optState;
    item.setAttribute('aria-label', `${fileItem.name}, photo ${idx + 1} of ${state.files.length}${decisionText}${optText}`);

    const badge = fileItem.filmstripBadgeDom;
    // Update choice badge overlays
    if (fileItem.decision === 'accepted_original') {
      badge.className = 'filmstrip-item-badge org';
      badge.textContent = 'O';
      badge.title = 'Accepted Original';
      badge.style.display = 'flex';
    } else if (fileItem.decision === 'accepted_metadata') {
      badge.className = 'filmstrip-item-badge org';
      badge.textContent = 'M';
      badge.title = 'Accepted Original with metadata changes';
      badge.style.display = 'flex';
    } else if (fileItem.decision === 'accepted_compressed') {
      badge.className = 'filmstrip-item-badge cmp';
      badge.textContent = 'C';
      badge.title = 'Accepted Compressed';
      badge.style.display = 'flex';
    } else {
      badge.style.display = 'none';
    }

    const targetContainer = fileItem.decision === 'pending' ? filmstripPending : filmstripAccepted;
    if (cell.parentElement !== targetContainer) {
      // The latest decision comes first, where the short strip shows it.
      if (targetContainer === filmstripAccepted) targetContainer.prepend(cell);
      else targetContainer.appendChild(cell);
    }

    if (fileItem.decision === 'pending') {
      pendingCount++;
    } else {
      acceptedCount++;
    }
  });

  // Show or hide the "Accept All Optimal" button
  if (pendingCount > 0) {
    acceptAllOptimalBtn.style.display = 'block';
  } else {
    acceptAllOptimalBtn.style.display = 'none';
  }

  const pendingLabel = document.getElementById('pending-label');

  // Update with placeholders if complete
  if (pendingCount === 0) {
    filmstripPending.style.display = 'none';
    completeWizardBtn.style.display = 'flex';
    if (pendingLabel) {
      pendingLabel.textContent = 'All reviewed';
      pendingLabel.classList.add('is-done');
    }
  } else {
    filmstripPending.style.display = ''; // app.css: a row, or a grid in the sidebar
    completeWizardBtn.style.display = 'none';
    if (pendingLabel) {
      pendingLabel.textContent = 'Remaining';
      pendingLabel.classList.remove('is-done');
    }
  }

  // Handle placeholder for accepted filmstrip
  const existingPlaceholder = filmstripAccepted.querySelector('.filmstrip-placeholder');
  if (acceptedCount === 0) {
    if (!existingPlaceholder) {
      const placeholder = document.createElement('div');
      placeholder.className = 'filmstrip-placeholder';
      placeholder.innerHTML = '<span>Photos you accept move here.</span>';
      filmstripAccepted.appendChild(placeholder);
    }
  } else {
    if (existingPlaceholder) {
      existingPlaceholder.remove();
    }
  }

  acceptedLabel.textContent = acceptedCount ? `Reviewed (${acceptedCount.toLocaleString()})` : 'Reviewed';
  updateShowAll();
  updateCompletionToast(pendingCount);
}

// The reviewed photos show one row. "Show all" opens the rest.
function updateShowAll() {
  const open = filmstripAccepted.classList.contains('is-open');
  showAllBtn.hidden = !open && filmstripAccepted.scrollHeight <= filmstripAccepted.clientHeight + 4;
  showAllBtn.textContent = open ? 'Show less' : 'Show all';
  showAllBtn.setAttribute('aria-expanded', String(open));
}
showAllBtn.addEventListener('click', () => {
  filmstripAccepted.classList.toggle('is-open');
  filmstripAccepted.scrollTop = 0;
  updateShowAll();
});
new ResizeObserver(updateShowAll).observe(filmstripAccepted);

function updateCompletionToast(pendingCount) {
  if (pendingCount > 0) {
    ui.isToastDismissed = false;
    completionToast.classList.remove('show');
    return;
  }

  if (state.currentView === 'wizard' && state.files.length > 0 && pendingCount === 0 && !ui.isToastDismissed) {
    completionToast.classList.add('show');
  } else {
    completionToast.classList.remove('show');
  }
}

completionToast.addEventListener('click', () => {
  onCompleteWizard();
});

toastCloseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  ui.isToastDismissed = true;
  completionToast.classList.remove('show');
});
