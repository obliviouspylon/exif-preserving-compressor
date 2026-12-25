// ---------------------------------
// VIEW 1: UPLOAD LOGIC
// ---------------------------------
import { state } from './state.js';
import {
  dropzone, filesInput, queueBox, queueList, queueCount, startWizardBtn,
  uploadProgressContainer, uploadProgressFill, uploadProgressLabel, uploadProgressPercent
} from './dom.js';
import { formatBytes, escapeHtml, isSupportedUpload } from './format.js';
import { runWorkerTask, cancelWorkerTask } from './worker-client.js';
import { switchView } from './views.js';
import { dropOptimization } from './optimizer-ui.js';
import { approvalChanged } from './approval.js';

dropzone.addEventListener('click', () => filesInput.click());

filesInput.addEventListener('change', () => {
  handleUploadQueue(filesInput.files);
  filesInput.value = '';
});

['dragenter', 'dragover'].forEach(name => {
  dropzone.addEventListener(name, e => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
});

['dragleave', 'drop'].forEach(name => {
  dropzone.addEventListener(name, e => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
  });
});

dropzone.addEventListener('drop', e => {
  if (e.dataTransfer.files) {
    handleUploadQueue(e.dataTransfer.files);
  }
});

// Sample image: a smooth gradient where low quality shows banding. It is
// fetched from the site and goes through the same path as a dropped file.
const SAMPLE = { url: 'samples/mesh-gradient-2000x1225.jpg', name: 'mesh-gradient-2000x1225.jpg' };
const sampleBtn = document.getElementById('sample-btn');
sampleBtn.addEventListener('click', async () => {
  sampleBtn.disabled = true;
  try {
    const res = await fetch(SAMPLE.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    await handleUploadQueue([new File([blob], SAMPLE.name, { type: 'image/jpeg' })]);
  } catch (err) {
    alert(`The sample image could not be loaded: ${err.message}`);
  } finally {
    sampleBtn.disabled = false;
  }
});

// Stable id per file, used to tag candidates and analysis results.
let nextFileId = 1;

// Reads a batch into the queue, four files at a time. Each entry is a File
// (a local file) or { file, source } (Phase 3 A04: an Immich original, with
// source.kind 'immich'). With quiet set, skipped files are returned instead of
// shown in an alert. Returns { added: [file ids], skipped: [names] }.
export async function handleUploadQueue(fileList, { quiet = false } = {}) {
  if (fileList.length === 0) return { added: [], skipped: [] };

  uploadProgressContainer.style.display = 'flex';
  startWizardBtn.disabled = true;

  const total = fileList.length;
  let processed = 0;
  updateProgressBar(0, total);

  const concurrency = 4; // Process up to 4 files concurrently
  const queue = [...fileList];
  const skippedNames = [];
  const added = [];

  const processNext = async () => {
    if (queue.length === 0) return;
    const entry = queue.shift();
    const file = entry instanceof Blob ? entry : entry.file;
    const source = entry instanceof Blob ? { kind: 'local' } : entry.source;

    if (!isSupportedUpload(file.name, file.type)) {
      skippedNames.push(file.name);
      processed++;
      updateProgressBar(processed, total);
      return processNext();
    }

    // The same file twice: an Immich asset by its ID, a local file by name
    // and size.
    const duplicate = source.kind === 'immich'
      ? state.files.some(f => f.source?.kind === 'immich' && f.source.assetId === source.assetId)
      : state.files.some(f => f.source?.kind !== 'immich' && f.name === file.name && f.size === file.size);
    if (duplicate) {
      processed++;
      updateProgressBar(processed, total);
      return processNext();
    }

    try {
      const originalUrl = URL.createObjectURL(file);
      // Parse metadata inside Web Worker concurrently
      const { originalSegments, pngInfo, webpInfo, thumbnail, detectedType, dimensions } = await runWorkerTask('extract_metadata', {
        file,
        name: file.name,
        type: file.type
      });

      const id = nextFileId++;
      added.push(id);
      state.files.push({
        id,
        source,
        name: file.name,
        type: detectedType,
        size: file.size,
        fileObj: file,
        originalSegments: originalSegments,
        pngInfo: pngInfo,
        webpInfo, // { animated, lossless, ... } of a WebP, else null
        dimensions: dimensions, // from the file header, before orientation
        originalUrl: originalUrl,
        thumbnail: thumbnail,
        compressedBlob: null,
        compressedSize: 0,
        compressedUrl: null,
        generation: 0, // counts candidates; each new compressed Blob gets the next number
        analysis: null, // see analysis.js
        quality: state.globalQuality,
        jpegEncoder: state.jpegEncoder, // jpeg/encoder.js
        decision: 'pending' // 'pending' | 'accepted_original' | 'accepted_compressed' | 'accepted_metadata'
      });
    } catch (err) {
      console.error("Error reading file metadata via worker: ", err);
      skippedNames.push(file.name);
    }

    processed++;
    updateProgressBar(processed, total);
    await processNext();
  };

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, fileList.length); i++) {
    workers.push(processNext());
  }
  await Promise.all(workers);

  if (skippedNames.length > 0 && !quiet) {
    const shown = skippedNames.slice(0, 10).join('\n');
    const more = skippedNames.length > 10 ? `\n...and ${skippedNames.length - 10} more` : '';
    alert(`Skipped ${skippedNames.length} file(s). Only JPEG, PNG and WebP files are supported.\n\n${shown}${more}`);
  }

  // Hidden together with the new list. Hiding it later moves the list up by
  // about 100 px, under the pointer of someone who is about to click.
  uploadProgressContainer.style.display = 'none';
  uploadProgressFill.style.width = '0%';
  renderQueue();
  return { added, skipped: skippedNames };
}

function updateProgressBar(curr, total) {
  const pct = Math.round((curr / total) * 100);
  uploadProgressFill.style.width = pct + '%';
  uploadProgressLabel.textContent = `Reading & extracting metadata (${curr}/${total})...`;
  uploadProgressPercent.textContent = pct + '%';
}

// Render files queue list UI
export function renderQueue() {
  queueList.innerHTML = '';
  dropzone.classList.toggle('is-compact', state.files.length > 0);

  if (state.files.length === 0) {
    queueBox.style.display = 'none';
    startWizardBtn.disabled = true;
    return;
  }

  queueBox.style.display = 'block';
  startWizardBtn.disabled = false;
  queueCount.textContent = `${state.files.length} Photo${state.files.length > 1 ? 's' : ''}`;

  state.files.forEach((fileItem, idx) => {
    const item = document.createElement('div');
    item.className = 'queue-item';

    const trashSvg = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;

    item.innerHTML = `
      <div class="queue-info">
        <img class="queue-thumb" alt="" loading="lazy" decoding="async">
        <div class="queue-details">
          <span class="queue-name" title="${escapeHtml(fileItem.name)}">${escapeHtml(fileItem.name)}</span>
          <span class="queue-size">${formatBytes(fileItem.size)}${fileItem.source?.kind === 'immich' ? ' <span class="queue-source">Immich</span>' : ''}</span>
        </div>
      </div>
      <button type="button" class="btn-icon-danger" data-remove-index="${idx}" title="Remove photo" aria-label="Remove ${escapeHtml(fileItem.name)}">
        ${trashSvg}
      </button>
    `;
    item.querySelector('.queue-thumb').src = fileItem.thumbnail || fileItem.originalUrl;
    queueList.appendChild(item);
  });
}

// One listener on the list serves every remove button. The page's Content
// Security Policy blocks inline onclick handlers.
queueList.addEventListener('click', e => {
  const button = e.target.closest('[data-remove-index]');
  if (button) removeOpenPhoto(state.files[Number(button.dataset.removeIndex)]);
});

// The user takes one photo out. Its optimizer run and its approval end too.
export function removeOpenPhoto(fileItem) {
  dropOptimization(fileItem);
  if (fileItem.decision !== 'pending') {
    // Its approval goes too, with a copy prepared for Immich.
    fileItem.decision = 'pending';
    fileItem.evidence = null;
    approvalChanged(fileItem);
  }
  removeFiles(f => f === fileItem);
}

// Takes every photo the test says yes to out of the queue.
export function removeFiles(test) {
  const current = state.files[state.currentIndex];
  for (let i = state.files.length - 1; i >= 0; i--) if (test(state.files[i])) removeQueueItem(i);
  state.currentIndex = Math.max(0, state.files.indexOf(current));
}

function removeQueueItem(idx) {
  const fileItem = state.files[idx];
  if (fileItem.originalUrl) {
    URL.revokeObjectURL(fileItem.originalUrl);
  }
  if (fileItem.compressedUrl) {
    URL.revokeObjectURL(fileItem.compressedUrl);
  }
  if (fileItem.filmstripDom) {
    fileItem.filmstripDom.remove();
  }
  if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
    cancelWorkerTask(fileItem.activeWorkerTaskId);
    fileItem.activeWorkerTaskId = null;
  }
  state.files.splice(idx, 1);
  renderQueue();
}

startWizardBtn.addEventListener('click', () => {
  state.currentIndex = 0;
  switchView('wizard');
});
