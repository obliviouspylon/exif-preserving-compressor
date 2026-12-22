// ---------------------------------
// WIZARD FILMSTRIP NAVIGATION AND COMPLETION TOAST
// ---------------------------------
import { state, ui } from './state.js';
import {
  filmstripPending, filmstripAccepted, acceptAllOptimalBtn, completeWizardBtn,
  completionToast, toastCloseBtn
} from './dom.js';
import { renderWizardItem, onCompleteWizard } from './wizard.js';
import { queueState, QUEUE_STATES } from './optimizer/batch.js';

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

    fileItem.filmstripDom = item;
    fileItem.filmstripBadgeDom = badge;
  });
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
  if (state.files.length > 0 && !state.files[0].filmstripDom) {
    initFilmstripDOM();
  }

  let pendingCount = 0;
  let acceptedCount = 0;

  state.files.forEach((fileItem, idx) => {
    const item = fileItem.filmstripDom;
    if (!item) return;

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
    if (item.parentElement !== targetContainer) {
      targetContainer.appendChild(item);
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
      pendingLabel.innerHTML = `
        <span style="font-size: 0.85rem; color: var(--success); display: flex; align-items: center; gap: 6px; font-weight: 600;">
          <svg style="width:16px;height:16px;stroke:currentColor;fill:none;flex-shrink:0" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
          </svg>
          All Reviewed!
        </span>
      `;
    }
  } else {
    filmstripPending.style.display = 'flex';
    completeWizardBtn.style.display = 'none';
    if (pendingLabel) {
      pendingLabel.textContent = 'Remaining Queue';
    }
  }

  // Handle placeholder for accepted filmstrip
  const existingPlaceholder = filmstripAccepted.querySelector('.filmstrip-placeholder');
  if (acceptedCount === 0) {
    if (!existingPlaceholder) {
      const placeholder = document.createElement('div');
      placeholder.className = 'filmstrip-placeholder';
      placeholder.style.cssText = 'font-size: 0.85rem; color: var(--text-muted); padding: 12px 6px; font-style: italic;';
      placeholder.innerHTML = '<span>No decisions made yet. Make a selection to populate this list.</span>';
      filmstripAccepted.appendChild(placeholder);
    }
  } else {
    if (existingPlaceholder) {
      existingPlaceholder.remove();
    }
  }

  updateCompletionToast(pendingCount);
}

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
