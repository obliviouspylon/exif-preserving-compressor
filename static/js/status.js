import { statusBanner } from './dom.js';

export function showStatus(text, type) {
  statusBanner.className = `status-banner ${type}`;
  statusBanner.style.display = 'flex';

  if (type === 'processing') {
    statusBanner.innerHTML = `<span class="spinner"></span> <span>${text}</span>`;
  } else {
    statusBanner.innerHTML = `<span>${text}</span>`;
  }
}

export function hideStatus() {
  statusBanner.style.display = 'none';
}
