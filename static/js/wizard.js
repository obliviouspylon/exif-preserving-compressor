// ---------------------------------
// VIEW 2: COMPRESSION & COMPARISON WIZARD
// ---------------------------------
import { state, ui } from './state.js';
import {
  wizardStepIndex, wizardFileName, sizeOriginal, sizeCompressed,
  qualitySlider, qualityValBadge, qualityGroup, pngInfoGroup, allowAbove85, qualityCapLabel,
  acceptOriginalBtn, acceptCompressedBtn, acceptOriginalBadge, acceptCompressedBadge,
  acceptMetadataBtn, acceptMetadataBadge, acceptAllOptimalBtn, completeWizardBtn, nextBtn, prevBtn
} from './dom.js';
import { formatBytes } from './format.js';
import { runWorkerTask, cancelWorkerTask } from './worker-client.js';
import { showStatus, hideStatus } from './status.js';
import { switchView } from './views.js';
import { renderFilmstrip } from './filmstrip.js';
import { scrollActiveItemIntoView } from './layout.js';
import { setOriginalSrc, setCandidateSrc, clearImages } from './comparison.js';
import { showFile } from './viewport.js';
import { isTooLarge, TOO_LARGE_MESSAGE } from './canvas-limit.js';
import { analyzeCandidate, markStale, approvalState, onAnalysisChange, waitForFinalResult, recordCompressionFailure, analysisState } from './analysis.js';
import { ssimulacra2Display, ssimulacra2Band } from './ssimulacra2.js';
import { render as renderDifference } from './difference-view.js';
import { renderStatsPanel } from './stats-panel.js';
import { renderMetadataPanel, renderStatus as renderMetadataStatus, onPlanChange } from './metadata/wizard-panel.js';
import { applyPlan } from './metadata/write.js';
import { isEmptyPlan, planKey } from './metadata/plan.js';
import { metadataOnly } from './metadata/original-only.js';
import { ensureDigest, decisionEvidence } from './report.js';
import { renderOptimizer, cancelOptimizationFor, dropOptimization } from './optimizer-ui.js';
import { outputType, formatLabel } from './output-format.js';
import { renderFormatGroup } from './convert-ui.js';
import { encoderFor, qualityCap } from './jpeg/encoder.js';
import { renderEncoder } from './encoder-ui.js';
import './batch-ui.js';

const qualityLabel = document.getElementById('quality-label');

// Compress single file in worker (with promise caching to prevent duplicate tasks)
export function getOrCompressItem(fileItem) {
  // Above the browser's canvas limit the encode would fail part way, so
  // refuse it with an explicit message (spec 1.7).
  if (isTooLarge(fileItem)) {
    return Promise.reject(new Error(TOO_LARGE_MESSAGE));
  }

  if (fileItem.compressedBlob && fileItem.compressedBlob.qualityTag === fileItem.quality) {
    return Promise.resolve(fileItem.compressedBlob);
  }

  if (fileItem.compressionPromise && fileItem.compressionPromise.qualityTag === fileItem.quality) {
    return fileItem.compressionPromise;
  }

  // Cancel any active stale worker task for this file
  if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
    cancelWorkerTask(fileItem.activeWorkerTaskId);
    fileItem.activeWorkerTaskId = null;
  }

  let currentTaskId = null;
  // The plan at the start: a later change resets the candidate (M03).
  const plan = isEmptyPlan(fileItem.metadataPlan) ? null : fileItem.metadataPlan;
  const promise = (async () => {
    try {
      let finalBlob = await runWorkerTask('compress', {
        file: fileItem.fileObj,
        quality: fileItem.quality,
        originalSegments: fileItem.originalSegments,
        type: outputType(fileItem),
        sourceType: fileItem.type,
        convert: fileItem.convert || null,
        encoder: encoderFor(fileItem)
      }, (id) => {
        currentTaskId = id;
        fileItem.activeWorkerTaskId = id;
      });

      // M03: the approved metadata changes go into the compressed photo,
      // and ExifTool's read-back is checked, before anyone sees it.
      if (plan) {
        try {
          finalBlob = await applyPlan(finalBlob, plan);
          if (fileItem.compressionPromise === promise) fileItem.metadataError = null;
        } catch (err) {
          if (fileItem.compressionPromise === promise) fileItem.metadataError = err;
          throw Object.assign(new Error(`The metadata changes could not be written: ${err.message}`), { metadata: true });
        }
      }

      finalBlob.qualityTag = fileItem.quality;

      // Only cache compressed blob if the promise has not been cancelled/cleared by GC
      if (fileItem.compressionPromise === promise) {
        fileItem.compressedBlob = finalBlob;
        fileItem.compressedSize = finalBlob.size;
        // A new candidate: older analysis results no longer apply.
        fileItem.generation++;
        finalBlob.generation = fileItem.generation;
      }
      return finalBlob;
    } catch (err) {
      if (err.metadata) throw err;
      throw new Error("Failed to render and compress image via worker: " + err.message);
    } finally {
      if (fileItem.compressionPromise === promise) {
        fileItem.compressionPromise = null;
      }
      if (fileItem.activeWorkerTaskId === currentTaskId) {
        fileItem.activeWorkerTaskId = null;
      }
    }
  })();

  promise.qualityTag = fileItem.quality;
  fileItem.compressionPromise = promise;
  return promise;
}

async function prefetchNextItem() {
  const nextIndex = state.currentIndex + 1;
  if (nextIndex >= state.files.length) return;

  const nextFile = state.files[nextIndex];
  // Only prefetch if not already compressed for its quality
  if (nextFile.compressedBlob && nextFile.compressedBlob.qualityTag === nextFile.quality) {
    return;
  }

  try {
    await getOrCompressItem(nextFile);
  } catch (err) {
    console.warn("Background prefetch compression failed: ", err);
  }
}

// Load active image to comparison view
export async function renderWizardItem() {
  if (state.files.length === 0) return;

  // Unload active preview images immediately to release GPU memory and prevent visual flash
  clearImages();

  // GC: Clean up unused Object URLs and compressed blobs
  state.files.forEach((fileItem, idx) => {
    // Revoke Object URLs for any non-active item to free GPU/texture memory
    if (idx !== state.currentIndex) {
      if (fileItem.compressedUrl) {
        URL.revokeObjectURL(fileItem.compressedUrl);
        fileItem.compressedUrl = null;
      }
    }

    // Clear cached compressed blobs for non-active, non-prefetched pending items,
    // or items that accepted the original file, to free CPU memory.
    if (idx !== state.currentIndex && idx !== state.currentIndex + 1) {
      if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
        cancelWorkerTask(fileItem.activeWorkerTaskId);
        fileItem.activeWorkerTaskId = null;
      }
      if (fileItem.decision !== 'accepted_compressed') {
        fileItem.compressedBlob = null;
        fileItem.compressedSize = 0;
        fileItem.compressionPromise = null;
      }
      if (fileItem.decision !== 'accepted_metadata') fileItem.metadataOnly = null;
    }
  });

  const fileItem = state.files[state.currentIndex];

  // Update basic headers
  wizardStepIndex.textContent = `Image ${state.currentIndex + 1} of ${state.files.length}`;
  wizardFileName.textContent = fileItem.name;
  renderMetadataPanel(fileItem);

  sizeOriginal.textContent = formatBytes(fileItem.size);
  sizeCompressed.innerHTML = `<span class="spinner"></span> Sizing...`;

  // Setup inputs depending on the output type: a lossless PNG has no quality.
  renderFormatGroup(fileItem);
  renderEncoder(fileItem);
  const lossless = outputType(fileItem) === 'image/png';
  if (lossless) {
    qualityGroup.style.display = 'none';
    pngInfoGroup.style.display = 'flex';
  } else {
    qualityGroup.style.display = 'block';
    pngInfoGroup.style.display = 'none';
    qualityLabel.textContent = `${formatLabel(outputType(fileItem))} Quality Setting`;

    // Configure limits based on loaded quality and checkbox state
    const cap = qualityCap(fileItem);
    qualityCapLabel.textContent = cap;
    if (fileItem.quality > cap) {
      allowAbove85.checked = true;
      qualitySlider.max = 100;
    } else {
      // Locked at the encoder's cap unless the checkbox is already checked
      if (allowAbove85.checked) {
        qualitySlider.max = 100;
      } else {
        qualitySlider.max = cap;
      }
    }

    qualitySlider.value = fileItem.quality;
    qualityValBadge.textContent = fileItem.quality;
    updateSliderColorAndTrack();
  }

  renderOptimizer(fileItem);
  renderMetadataOnly(fileItem);

  // Render Left Panel (Original)
  // A different file starts fitted; the same file keeps its zoom and pan.
  showFile(fileItem);
  reflectAnalysis(fileItem);
  setOriginalSrc(fileItem.originalUrl);

  // Configure next/prev buttons immediately so navigation is never blocked
  const hasPending = state.files.some(f => f.decision === 'pending');
  nextBtn.disabled = (state.currentIndex === state.files.length - 1) && !hasPending;
  prevBtn.disabled = state.currentIndex === 0;

  try {
    const compressedBlob = await getOrCompressItem(fileItem);

    // Guard against stale callbacks if the user navigated away while compressing
    if (state.files[state.currentIndex] !== fileItem) {
      return;
    }

    showCandidate(fileItem, compressedBlob);
  } catch (err) {
    showCompressionError(fileItem, err);
  }

  // Keep filmstrip active element updated
  renderFilmstrip();
  scrollActiveItemIntoView();

  // Pre-compress next image in background after idle
  setTimeout(() => {
    prefetchNextItem();
  }, 300);
}

// Shows the current candidate: image, size badge, size warning, decision
// buttons, then starts its analysis.
function showCandidate(fileItem, compressedBlob) {
  if (fileItem.compressedUrl) {
    URL.revokeObjectURL(fileItem.compressedUrl);
  }
  fileItem.compressedUrl = URL.createObjectURL(compressedBlob);
  setCandidateSrc(fileItem.compressedUrl);

  const ratio = ((fileItem.size - compressedBlob.size) / fileItem.size) * 100;
  sizeCompressed.textContent = `${formatBytes(compressedBlob.size)} (${ratio >= 0 ? '-' : '+'}${Math.abs(ratio).toFixed(1)}%)`;
  if (ratio > 0) {
    sizeCompressed.className = "size-badge savings";
  } else if (ratio < 0) {
    sizeCompressed.className = "size-badge bloated";
  } else {
    sizeCompressed.className = "size-badge";
  }

  updateSizeWarning(fileItem, compressedBlob.size);
  acceptOriginalBadge.textContent = formatBytes(fileItem.size);
  acceptCompressedBadge.textContent = formatBytes(compressedBlob.size);
  updateDecisionButtonsActiveState(fileItem);
  analyzeCandidate(fileItem, compressedBlob);
  // Candidate identity: the digest of the final bytes.
  ensureDigest(compressedBlob).then(() => {
    if (state.files[state.currentIndex] === fileItem && fileItem.compressedBlob === compressedBlob) reflectAnalysis(fileItem);
  });
  renderMetadataStatus(fileItem);
}

function showCompressionError(fileItem, err) {
  if (err.message === "Task cancelled") return;
  if (state.files[state.currentIndex] !== fileItem) return;
  if (err.message === TOO_LARGE_MESSAGE) {
    sizeCompressed.textContent = TOO_LARGE_MESSAGE;
    sizeCompressed.className = "size-badge bloated";
    acceptCompressedBadge.textContent = TOO_LARGE_MESSAGE;
    analyzeCandidate(fileItem, null); // records the explicit status
  } else {
    console.error("Compression error: ", err);
    const notDecoded = !err.metadata && /decod/i.test(err.message);
    sizeCompressed.textContent = err.metadata ? "Metadata not written" : notDecoded ? "Could not decode" : "Compression failed";
    sizeCompressed.className = "size-badge bloated";
    acceptCompressedBadge.textContent = "None";
    // An explicit status, so the score line does not say "calculating" and
    // no earlier score is shown for this file.
    recordCompressionFailure(fileItem, notDecoded
      ? 'the browser could not decode this image. The file may be damaged.'
      : err.metadata ? `${err.message} See Embedded metadata.` : `compression failed (${err.message}).`);
  }
  renderMetadataStatus(fileItem);
  updateDecisionButtonsActiveState(fileItem);
}

// M04: the third choice, the original picture with the metadata changes. It
// is offered only when there are changes, and only after they were written
// and checked, so its size is the real one.
function renderMetadataOnly(fileItem) {
  const entry = metadataOnly(fileItem);
  acceptMetadataBtn.hidden = !entry;
  if (!entry) return;
  const show = () => {
    if (state.files[state.currentIndex] !== fileItem || fileItem.metadataOnly !== entry) return;
    acceptMetadataBtn.disabled = !entry.blob;
    if (entry.blob) {
      const more = entry.blob.size - fileItem.size;
      const change = more === 0 ? 'same size' : `${formatBytes(Math.abs(more))} ${more > 0 ? 'larger' : 'smaller'}`;
      acceptMetadataBadge.textContent = `${formatBytes(entry.blob.size)} · ${change}`;
    } else {
      acceptMetadataBadge.textContent = entry.error ? 'Not written' : 'Writing…';
    }
    updateDecisionButtonsActiveState(fileItem);
    renderMetadataStatus(fileItem);
  };
  show();
  if (!entry.blob) entry.promise.then(show, show);
}

// The choice that gives the smallest file and keeps the metadata changes.
function smallestChoice(fileItem) {
  if ((fileItem.compressedSize || fileItem.size) < fileItem.size) return 'accepted_compressed';
  return isEmptyPlan(fileItem.metadataPlan) ? 'accepted_original' : 'accepted_metadata';
}

const DECISION_BUTTONS = {
  accepted_original: acceptOriginalBtn,
  accepted_compressed: acceptCompressedBtn,
  accepted_metadata: acceptMetadataBtn,
};

function updateSizeWarning(fileItem, compressedSize) {
  const sizeWarningGroup = document.getElementById('size-warning-group');
  const sizeWarningExplanation = document.getElementById('size-warning-explanation');
  if (!sizeWarningGroup || !sizeWarningExplanation) return;

  const out = outputType(fileItem);
  if (compressedSize > fileItem.size || (out === 'image/png' && compressedSize >= fileItem.size)) {
    let explanation = "";
    if (out === 'image/png') {
      explanation = "oxipng found no smaller lossless encoding for this PNG. The original is already compressed well, so keep it.";
    } else if (out !== fileItem.type) {
      explanation = `Converting this PNG to ${formatLabel(out)} at the selected quality gives a larger file than the PNG. Lower the quality, or keep the PNG.`;
    } else {
      explanation = "Re-compressing this JPEG at the selected quality setting yields a larger file than the original. This occurs if the original image was already highly compressed, or if the quality slider is set too high. Try lowering the quality setting.";
    }
    sizeWarningExplanation.innerHTML = explanation;
    sizeWarningGroup.style.display = 'flex';
  } else {
    sizeWarningGroup.style.display = 'none';
  }
}

function updateDecisionButtonsActiveState(fileItem) {
  for (const button of Object.values(DECISION_BUTTONS)) button.classList.remove('selected', 'recommended');
  if (fileItem.decision !== 'pending') {
    DECISION_BUTTONS[fileItem.decision]?.classList.add('selected');
  } else {
    // Highlight only the border/outline for the recommended (smaller) one
    DECISION_BUTTONS[smallestChoice(fileItem)].classList.add('recommended');
  }
}

// Set decision for current photo
function makeDecision(choice) {
  if (state.files.length === 0) return;
  const fileItem = state.files[state.currentIndex];
  // Approving the candidate waits for its full-resolution score.
  if (choice === 'accepted_compressed' && !approvalState(fileItem).allowed) return;
  // The original with changes has to be written and checked first.
  if (choice === 'accepted_metadata' && !metadataOnly(fileItem)?.blob) return;
  if (fileItem.decision !== choice) {
    ui.isToastDismissed = false;
  }
  fileItem.decision = choice;
  fileItem.userSelected = true; // Mark as explicitly set by user
  // Freeze what the decision was based on: the candidate and its score.
  fileItem.evidence = decisionEvidence(fileItem);
  const blob = fileItem.compressedBlob;
  if (choice === 'accepted_compressed' && blob && !blob.sha256) {
    ensureDigest(blob).then(hex => {
      const e = fileItem.evidence;
      if (e && e.candidateGeneration === blob.generation) e.candidateSha256 = hex;
    });
  }
  updateDecisionButtonsActiveState(fileItem);

  // Clean up compressed blob immediately if the original's picture is kept
  if (choice !== 'accepted_compressed') {
    if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
      cancelWorkerTask(fileItem.activeWorkerTaskId);
      fileItem.activeWorkerTaskId = null;
    }
    fileItem.compressedBlob = null;
    fileItem.compressionPromise = null;
    if (fileItem.compressedUrl) {
      URL.revokeObjectURL(fileItem.compressedUrl);
      fileItem.compressedUrl = null;
    }
  }

  // Update filmstrip overlay and summary row
  renderFilmstrip();

  // Automatically advance to the next photo after a short delay
  setTimeout(() => {
    if (state.currentIndex < state.files.length - 1) {
      state.currentIndex++;
      renderWizardItem();
    } else {
      // Loop back to first pending item if at the bottom and some are still pending
      const firstPendingIndex = state.files.findIndex(f => f.decision === 'pending');
      if (firstPendingIndex !== -1) {
        state.currentIndex = firstPendingIndex;
        renderWizardItem();
      } else {
        // If it was the last photo and none are pending, focus completion button
        completeWizardBtn.focus();
      }
    }
  }, 100);
}

function updateSliderColorAndTrack() {
  const val = parseInt(qualitySlider.value);
  const min = parseInt(qualitySlider.min) || 1;
  const max = parseInt(qualitySlider.max) || 85;
  const shown = state.files[state.currentIndex];
  const cap = shown ? qualityCap(shown) : 85;
  const pct = ((val - min) / (max - min)) * 100;

  let color = '#10b981'; // Green (80 to the cap)
  let glow = 'rgba(16, 185, 129, 0.35)';
  let hoverColor = '#34d399';

  if (val < 80) {
    color = '#eab308'; // Yellow
    glow = 'rgba(234, 179, 8, 0.35)';
    hoverColor = '#facc15';
  } else if (val > cap) {
    color = '#ef4444'; // Red
    glow = 'rgba(239, 68, 68, 0.35)';
    hoverColor = '#f87171';
  }

  // Update CSS variables
  document.documentElement.style.setProperty('--slider-color', color);
  document.documentElement.style.setProperty('--slider-glow', glow);
  document.documentElement.style.setProperty('--slider-color-hover', hoverColor);

  // Fill track up to thumb
  qualitySlider.style.background = `linear-gradient(to right, ${color} 0%, ${color} ${pct}%, rgba(255, 255, 255, 0.1) ${pct}%, rgba(255, 255, 255, 0.1) 100%)`;

  // Update badge styling
  qualityValBadge.style.color = color;
  qualityValBadge.style.borderColor = color + '40';
  qualityValBadge.style.background = color + '15';
}

acceptOriginalBtn.addEventListener('click', () => makeDecision('accepted_original'));
acceptCompressedBtn.addEventListener('click', () => makeDecision('accepted_compressed'));
acceptMetadataBtn.addEventListener('click', () => makeDecision('accepted_metadata'));

let compressionTimeout = null;

// An approval of the compressed file covers the exact bytes the user saw.
// A new quality produces new bytes, so the decision returns to pending.
// Accepting the original stays valid, because the original does not change.
function invalidateCandidateApproval(fileItem) {
  if (fileItem.decision === 'accepted_compressed') returnToPending(fileItem);
}

function returnToPending(fileItem) {
  fileItem.decision = 'pending';
  fileItem.evidence = null;
  fileItem.userSelected = false;
  if (state.files[state.currentIndex] === fileItem) updateDecisionButtonsActiveState(fileItem);
  renderFilmstrip();
}

// PL02: the output format changed. The current candidate, its score and any
// approval of it describe other bytes, so they are dropped. Accepting the
// original stays valid.
export function resetCandidate(fileItem) {
  if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
    cancelWorkerTask(fileItem.activeWorkerTaskId);
    fileItem.activeWorkerTaskId = null;
  }
  fileItem.compressionPromise = null;
  fileItem.compressedBlob = null;
  fileItem.compressedSize = 0;
  if (fileItem.compressedUrl) {
    URL.revokeObjectURL(fileItem.compressedUrl);
    fileItem.compressedUrl = null;
  }
  invalidateCandidateApproval(fileItem);
  markStale(fileItem);
}

// Helper to trigger compression and update only compressed side view/stats
// Encodes for the image on screen. A batch optimization (O05) waits while
// any are running, so the slider stays responsive.
let foregroundEncodes = 0;

export function foregroundBusy() {
  const a = analysisState();
  return foregroundEncodes > 0 || !!a.running || a.queued.length > 0;
}

async function triggerCompression(fileItem) {
  sizeCompressed.innerHTML = `<span class="spinner"></span> Sizing...`;

  try {
    foregroundEncodes++;
    let compressedBlob;
    try {
      compressedBlob = await getOrCompressItem(fileItem);
    } finally {
      foregroundEncodes--;
    }

    // Guard against stale callbacks if the user navigated away while compressing
    if (state.files[state.currentIndex] !== fileItem) {
      return;
    }

    showCandidate(fileItem, compressedBlob);
  } catch (err) {
    showCompressionError(fileItem, err);
  }
}

function syncSlider(fileItem) {
  qualitySlider.value = fileItem.quality;
  qualityValBadge.textContent = fileItem.quality;
  updateSliderColorAndTrack();
}

// Phase 2 O04: shows a candidate the optimizer verified, without a new
// encode, so the viewer, score and approval refer to the exact bytes the
// optimizer checked. Called only on a user action: the user started the
// optimization, or clicked to load its result.
export function loadVerifiedCandidate(fileItem, quality, blob) {
  clearTimeout(compressionTimeout);
  // The file has to carry the photo's current metadata changes. A changed
  // plan drops the optimizer's result, so this only guards against a mistake.
  const plan = isEmptyPlan(fileItem.metadataPlan) ? null : planKey(fileItem.metadataPlan);
  if ((blob.metadata ? blob.metadata.planKey : null) !== plan) return;
  fileItem.metadataError = null;
  if (fileItem.activeWorkerTaskId !== undefined && fileItem.activeWorkerTaskId !== null) {
    cancelWorkerTask(fileItem.activeWorkerTaskId);
    fileItem.activeWorkerTaskId = null;
  }
  fileItem.compressionPromise = null;
  fileItem.quality = quality;
  invalidateCandidateApproval(fileItem);
  markStale(fileItem);
  blob.qualityTag = quality;
  fileItem.compressedBlob = blob;
  fileItem.compressedSize = blob.size;
  fileItem.generation++;
  blob.generation = fileItem.generation;
  if (state.files[state.currentIndex] !== fileItem) return;
  syncSlider(fileItem);
  showCandidate(fileItem, blob);
  renderFilmstrip();
}

// Phase 2 O04: "View" on a tested candidate. Same as moving the slider.
export function selectQuality(fileItem, quality) {
  if (fileItem.quality === quality && fileItem.compressedBlob && fileItem.compressedBlob.qualityTag === quality) return;
  fileItem.quality = quality;
  invalidateCandidateApproval(fileItem);
  markStale(fileItem);
  cancelOptimizationFor(fileItem);
  if (state.files[state.currentIndex] !== fileItem) return;
  syncSlider(fileItem);
  triggerCompression(fileItem);
}

// Quality slider trigger re-compression live (debounced)
qualitySlider.addEventListener('input', () => {
  const val = parseInt(qualitySlider.value);
  qualityValBadge.textContent = val;
  updateSliderColorAndTrack();

  if (state.files.length === 0) return;
  const fileItem = state.files[state.currentIndex];
  if (outputType(fileItem) === 'image/png') return; // a lossless PNG has no quality

  fileItem.quality = val;
  invalidateCandidateApproval(fileItem);
  markStale(fileItem);
  cancelOptimizationFor(fileItem); // a manual change supersedes the optimizer

  clearTimeout(compressionTimeout);
  compressionTimeout = setTimeout(() => {
    triggerCompression(fileItem);
  }, 150);
});

// Checkbox to unlock values above the encoder's cap
allowAbove85.addEventListener('change', () => {
  if (state.files.length === 0) return;
  const fileItem = state.files[state.currentIndex];

  if (allowAbove85.checked) {
    qualitySlider.max = 100;
  } else {
    const val = parseInt(qualitySlider.value);
    const cap = qualityCap(fileItem);
    qualitySlider.max = cap;

    if (val > cap) {
      qualitySlider.value = cap;
      qualityValBadge.textContent = cap;
      fileItem.quality = cap;
      invalidateCandidateApproval(fileItem);
      markStale(fileItem);
      triggerCompression(fileItem);
      return;
    }
  }
  updateSliderColorAndTrack();
});

// Navigation triggers
nextBtn.addEventListener('click', () => {
  if (state.currentIndex < state.files.length - 1) {
    state.currentIndex++;
    renderWizardItem();
  } else {
    const firstPendingIndex = state.files.findIndex(f => f.decision === 'pending');
    if (firstPendingIndex !== -1) {
      state.currentIndex = firstPendingIndex;
      renderWizardItem();
    }
  }
});

prevBtn.addEventListener('click', () => {
  if (state.currentIndex > 0) {
    state.currentIndex--;
    renderWizardItem();
  }
});

export async function onCompleteWizard() {
  const pendingCnt = state.files.filter(f => f.decision === 'pending').length;
  if (pendingCnt > 0) {
    alert(`Please explicitly choose either Original or Compressed for the remaining ${pendingCnt} pending photo(s) before continuing.`);
    return;
  }

  // Wait for any active compressions to finish
  const activeCompressions = state.files.filter(f => f.decision === 'accepted_compressed' && !f.compressedBlob && f.compressionPromise);
  if (activeCompressions.length > 0) {
    showStatus("Finishing pending compressions...", "processing");
    try {
      await Promise.all(activeCompressions.map(f => f.compressionPromise));
    } catch (err) {
      console.error("Error waiting for active compressions:", err);
    }
    hideStatus();
  }

  switchView('summary');
}

async function acceptAllRemainingOptimal() {
  const pendingFiles = state.files.filter(f => f.decision === 'pending');
  if (pendingFiles.length === 0) return;

  const confirmMessage = "This will automatically select the smaller (optimal) file size for all remaining photos. Each compressed photo is scored at full resolution first, which can take a while for large photos.\n\nWarning: For JPEGs, this will apply lossy compression, which may result in a slight loss of visual detail. Do you want to proceed?";
  if (!confirm(confirmMessage)) return;

  showStatus("Processing all remaining files...", "processing");
  ui.isToastDismissed = false;
  try {
    for (const [i, fileItem] of pendingFiles.entries()) {
      if (state.currentView !== 'wizard') break;
      showStatus(`Compressing and scoring ${i + 1} of ${pendingFiles.length}: ${fileItem.name}`, "processing");

      let compressedBlob = null;
      try {
        compressedBlob = await getOrCompressItem(fileItem);
      } catch (err) {
        // An image above the canvas limit keeps its original picture.
        if (err.message !== TOO_LARGE_MESSAGE) throw err;
      }
      if (compressedBlob && compressedBlob.size < fileItem.size) {
        // Like a manual approval, wait for the full-resolution score (owner
        // decision 2026-12-18). The choice stays by size; the score is
        // recorded as the decision's evidence.
        await Promise.all([waitForFinalResult(fileItem, compressedBlob), ensureDigest(compressedBlob)]);
        if (fileItem.decision !== 'pending' || fileItem.compressedBlob !== compressedBlob) continue;
        fileItem.decision = 'accepted_compressed';
      } else {
        // The metadata changes are kept even when compression saves nothing.
        const withChanges = metadataOnly(fileItem);
        if (withChanges) {
          await withChanges.promise;
          if (fileItem.decision !== 'pending' || fileItem.metadataOnly !== withChanges) continue;
        }
        fileItem.decision = withChanges ? 'accepted_metadata' : 'accepted_original';
        fileItem.compressedBlob = null;
        fileItem.compressionPromise = null;
        if (fileItem.compressedUrl) {
          URL.revokeObjectURL(fileItem.compressedUrl);
          fileItem.compressedUrl = null;
        }
      }
      fileItem.userSelected = true;
      fileItem.evidence = decisionEvidence(fileItem);
    }

    renderFilmstrip();
    hideStatus();

    if (state.files[state.currentIndex]) {
      renderWizardItem();
    }
  } catch (err) {
    console.error("Error accepting all optimal: ", err);
    showStatus("Error processing files: " + err.message, "error");
  }
}

acceptAllOptimalBtn.addEventListener('click', acceptAllRemainingOptimal);
completeWizardBtn.addEventListener('click', onCompleteWizard);

function isFormField(target) {
  if (!(target instanceof Element)) return false;
  return target.isContentEditable || target.matches('input, select, textarea');
}

function isActivatable(target) {
  return target instanceof Element && target.matches('button, a[href], summary, [role="button"]');
}

// Keyboard Hotkey listener
window.addEventListener('keydown', e => {
  if (state.currentView !== 'wizard') return;
  // Keys typed into a form field belong to that field. Without this check,
  // ArrowLeft on the quality slider also accepted the original image.
  if (isFormField(e.target)) return;
  // Enter and Space on a focused button or link activate that control. Without
  // this check, Enter on Accept Original ran the Enter hotkey instead.
  if ((e.key === 'Enter' || e.key === ' ') && isActivatable(e.target)) return;

  // Close hotkeys drawer on any keypress
  const drawer = document.getElementById('hotkeys-drawer');
  if (drawer && drawer.classList.contains('open')) {
    drawer.classList.remove('open');
  }

  const key = e.key.toLowerCase();
  if (key === 'o' || e.key === 'ArrowLeft') {
    makeDecision('accepted_original');
  } else if (key === 'c' || e.key === 'ArrowRight') {
    makeDecision('accepted_compressed');
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const fileItem = state.files[state.currentIndex];
    if (fileItem) {
      // While the candidate is being scored, Enter does nothing rather
      // than fall back to the original.
      makeDecision(smallestChoice(fileItem));
    }
  } else if (e.key === ' ') {
    e.preventDefault(); // prevent scroll
    // Skip or next
    if (state.currentIndex < state.files.length - 1) {
      state.currentIndex++;
      renderWizardItem();
    } else {
      const firstPendingIndex = state.files.findIndex(f => f.decision === 'pending');
      if (firstPendingIndex !== -1) {
        state.currentIndex = firstPendingIndex;
        renderWizardItem();
      } else {
        switchView('summary');
      }
    }
  } else if (e.key === '[') {
    if (state.currentIndex > 0) {
      state.currentIndex--;
      renderWizardItem();
    }
  }
});

// Score and status of the image on screen. Also written as data attributes
// on the viewer, which the tests read.
function reflectAnalysis(fileItem) {
  const container = document.getElementById('comparison-container');
  const row = document.getElementById('analysis-row');
  const scoreEl = document.getElementById('analysis-score');
  const scopeEl = document.getElementById('analysis-scope');
  const a = fileItem && fileItem.analysis;

  container.dataset.analysisStatus = a ? a.status : 'none';
  container.dataset.analysisKey = a ? a.key : '';
  container.dataset.analysisReason = a && a.reason ? a.reason : '';
  container.dataset.analysisStale = a && a.stale ? 'true' : 'false';
  row.dataset.status = a ? a.status : 'none';
  row.dataset.stale = a && a.stale ? 'true' : 'false';

  let score = '';
  let scope = '';
  if (!a || a.status === 'pending') {
    score = 'Similarity score: calculating…';
  } else if (a.stale) {
    score = 'Similarity score: updating for the new quality…';
  } else if (a.status === 'unavailable') {
    score = `No similarity score: ${escapeHtml(a.reason)}`;
  } else if (a.status === 'error') {
    score = `Similarity score failed: ${escapeHtml(a.reason)}`;
  } else {
    const sc = a.full || a.preview;
    const s2 = sc.ssimulacra2;
    const identical = !!(a.stats && a.stats.identical);
    const shown = ssimulacra2Display(s2.score, identical);
    if (shown === null) {
      score = `No similarity score: ${escapeHtml(s2.unavailable || 'not available')}`;
    } else {
      const ssim = sc.ssim && sc.ssim.ssimRaw !== null ? ` · SSIM ${sc.ssim.ssimRaw.toFixed(4)}` : '';
      score = `SSIMULACRA 2 <strong>${shown}/100</strong> ${ssimulacra2Band(s2.score)}<span class="analysis-secondary">${ssim}</span>`;
    }
    if (a.warnings && a.warnings.length) {
      score += ` <span class="analysis-warning" title="${escapeHtml(a.warnings.join(' '))}">Warning: see Advanced statistics</span>`;
    }
    scope = a.full
      ? 'Full resolution'
      : `Preview estimate · ${Math.max(sc.measuredWidth, sc.measuredHeight)} px · full resolution running`;
  }
  scoreEl.innerHTML = score;
  scopeEl.textContent = scope;
  updateApprovalGate(fileItem);
  renderDifference();
  renderStatsPanel(fileItem);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Accept Compressed waits for the full-resolution score of the current
// candidate. Without any possible score it stays available, with the reason.
function updateApprovalGate(fileItem) {
  if (!fileItem) return;
  const gate = approvalState(fileItem);
  acceptCompressedBtn.disabled = !gate.allowed;
  acceptCompressedBtn.dataset.gate = gate.label || '';
  if (gate.label) {
    acceptCompressedBadge.textContent = gate.label;
    acceptCompressedBtn.title = gate.warning || '';
  } else if (fileItem.compressedBlob) {
    acceptCompressedBadge.textContent = formatBytes(fileItem.compressedBlob.size);
    acceptCompressedBtn.title = '';
  }
  if (gate.allowed && gate.label && fileItem.compressedBlob) {
    // "No score": show the size and the warning together.
    acceptCompressedBadge.textContent = `${formatBytes(fileItem.compressedBlob.size)} · No score`;
  }
}

onAnalysisChange(fileItem => {
  if (state.files[state.currentIndex] === fileItem) reflectAnalysis(fileItem);
});

// M03: the user applied or discarded metadata changes for a photo. The plan
// is part of the candidate, so its candidate, score and approval go.
onPlanChange((fileItem, plan) => {
  fileItem.metadataPlan = plan;
  fileItem.metadataError = null;
  fileItem.metadataOnly = null;
  if (fileItem.decision === 'accepted_metadata') returnToPending(fileItem);
  dropOptimization(fileItem); // its files hold the old metadata
  resetCandidate(fileItem);
  if (state.files[state.currentIndex] === fileItem) renderWizardItem();
});
