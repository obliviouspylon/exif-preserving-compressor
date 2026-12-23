// ---------------------------------
// STEP 3: SUMMARY & ZIP EXPORT LOGIC
// ---------------------------------
import { state, ui } from './state.js';
import {
  statsPercentage, statsTotalOrig, statsTotalRes, statsTotalSaved, statsCntOrig, statsCntComp,
  summaryTableBody, downloadZipBtn, restartBtn, queueBox
} from './dom.js';
import { formatBytes, escapeHtml } from './format.js';
import { runWorkerTask, cancelWorkerTask } from './worker-client.js';
import { showStatus, hideStatus } from './status.js';
import { switchView } from './views.js';
import { getOrCompressItem } from './wizard.js';
import { metadataOnly } from './metadata/original-only.js';
import { isEmptyPlan } from './metadata/plan.js';
import { renderQueue } from './upload.js';
import { reportRows, reportSummary, toCsv, zipNames } from './report.js';
import { outputType, formatLabel, outputName } from './output-format.js';
import { renderReplaceButton } from './immich/replace-ui.js';
import { renderFinish } from './immich/finish-ui.js';

const statsScored = document.getElementById('stats-scored');
const statsMeanScore = document.getElementById('stats-mean-score');
const statsFromOptimizer = document.getElementById('stats-from-optimizer');
const statsMetaRow = document.getElementById('stats-meta-row');
const statsCntMeta = document.getElementById('stats-cnt-meta');
const downloadReportBtn = document.getElementById('download-report-btn');

// Similarity cell: the score the decision was based on.
function similarityCell(row) {
  // The original's bytes are kept, so no candidate score applies to it.
  if (row.decision === 'accepted_original') return '<span title="Original kept">N/A</span>';
  if (row.decision === 'accepted_metadata') return '<span title="Original picture, only metadata changed">N/A</span>';
  if (row.ssimulacra2Display === null) {
    const why = row.scoreStatus === 'unavailable' || row.scoreStatus === 'error' ? row.warnings : 'Not scored at decision time';
    return `<span title="${escapeHtml(why || '')}">No score</span>`;
  }
  const scope = row.scope === 'full' ? 'full resolution' : 'preview estimate';
  const ssim = row.ssimRaw !== null ? `, SSIM ${row.ssimRaw.toFixed(4)}` : '';
  return `<span title="SSIMULACRA 2 ${row.ssimulacra2.toFixed(2)}${ssim}, ${scope}">${row.ssimulacra2Display}/100${row.scope === 'full' ? '' : ' (preview)'}</span>`;
}

export function renderSummary() {
  summaryTableBody.innerHTML = '';
  renderReplaceButton();
  renderFinish();

  let totalOriginalSize = 0;
  let totalFinalSize = 0;
  let cntOrig = 0;
  let cntComp = 0;
  let cntMeta = 0;

  const rows = reportRows(state.files);

  state.files.forEach((fileItem, idx) => {
    const sizeOrig = fileItem.size;
    const withChanges = fileItem.decision === 'accepted_metadata';
    const sizeRes = fileItem.decision === 'accepted_compressed' ? fileItem.compressedSize
      : withChanges ? rows[idx].finalBytes : fileItem.size;

    totalOriginalSize += sizeOrig;
    totalFinalSize += sizeRes;

    if (fileItem.decision === 'accepted_original') cntOrig++;
    else if (withChanges) cntMeta++;
    else cntComp++;

    const savings = sizeOrig - sizeRes;
    const savingsPct = ((savings / sizeOrig) * 100).toFixed(1);

    // PL02: an accepted conversion shows its new name and format.
    const converted = fileItem.decision === 'accepted_compressed' && fileItem.convert;
    const picture = fileItem.decision !== 'accepted_compressed' ? 'Original'
      : converted ? `Converted to ${formatLabel(outputType(fileItem))}` : 'Compressed';
    const changed = fileItem.decision !== 'accepted_original' && !isEmptyPlan(fileItem.metadataPlan);
    const badge = changed ? `${picture} + Metadata Changes` : picture;
    const newName = converted
      ? `<div class="tbl-converted">Saved as ${escapeHtml(outputName(fileItem))}</div>`
      : '';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <div class="tbl-name" title="${escapeHtml(fileItem.name)}">${escapeHtml(fileItem.name)}</div>${newName}
      </td>
      <td>${formatBytes(sizeOrig)}</td>
      <td>${formatBytes(sizeRes)}</td>
      <td class="${savings > 0 ? 'tbl-saved' : savings < 0 ? 'tbl-grew' : ''}">
        ${savings !== 0 ? `${savingsPct}%` : '0.0%'}
      </td>
      <td>${similarityCell(rows[idx])}</td>
      <td>
        <span class="tbl-badge ${fileItem.decision === 'accepted_compressed' ? 'compressed' : 'original'}">
          ${badge}
        </span>
      </td>
      <td>
        <button type="button" class="tbl-action-edit" data-edit-index="${idx}">Modify</button>
      </td>
    `;
    summaryTableBody.appendChild(tr);
  });

  // Update aggregate badges
  statsTotalOrig.textContent = formatBytes(totalOriginalSize);
  statsTotalRes.textContent = formatBytes(totalFinalSize);

  const totalSaved = totalOriginalSize - totalFinalSize;
  statsTotalSaved.textContent = formatBytes(totalSaved);

  const savedPct = totalOriginalSize > 0 ? ((totalSaved / totalOriginalSize) * 100).toFixed(1) : '0';
  statsPercentage.textContent = `${savedPct}%`;

  statsCntOrig.textContent = cntOrig;
  statsCntComp.textContent = cntComp;
  statsMetaRow.hidden = cntMeta === 0;
  statsCntMeta.textContent = cntMeta;

  const summary = reportSummary(rows);
  statsScored.textContent = `${summary.scoredFull} of ${summary.files}`;
  statsMeanScore.textContent = summary.meanScoreAccepted === null
    ? 'None'
    : (() => {
      const n = summary.acceptedCompressed - summary.acceptedWithoutFullScore;
      return `${summary.meanScoreAccepted.toFixed(1)} (${n} image${n === 1 ? '' : 's'})`;
    })();

  statsFromOptimizer.textContent = `${summary.acceptedFromOptimizer} of ${summary.acceptedCompressed}`;

  // Success styling if savings exist
  if (totalSaved > 0) {
    statsPercentage.style.color = "var(--success)";
  } else {
    statsPercentage.style.color = "var(--text-main)";
  }
}

// One listener on the table serves every Modify button. The page's Content
// Security Policy blocks inline onclick handlers.
summaryTableBody.addEventListener('click', e => {
  const button = e.target.closest('[data-edit-index]');
  if (!button) return;
  state.currentIndex = Number(button.dataset.editIndex);
  switchView('wizard');
});

// Compile accepted buffers into ZIP client-side via Worker
downloadZipBtn.addEventListener('click', async () => {
  downloadZipBtn.disabled = true;
  showStatus('Compiling photos and generating download ZIP...', 'processing');

  try {
    // Ensure any active or missing compression is fully resolved
    const names = zipNames(state.files.map(outputName));
    const filesPayload = await Promise.all(state.files.map(async (fileItem, i) => {
      let blob;
      if (fileItem.decision === 'accepted_compressed') {
        if (fileItem.compressedBlob) {
          blob = fileItem.compressedBlob;
        } else if (fileItem.compressionPromise) {
          blob = await fileItem.compressionPromise;
        } else {
          blob = await getOrCompressItem(fileItem);
        }
      } else if (fileItem.decision === 'accepted_metadata') {
        blob = await metadataOnly(fileItem).promise;
      } else {
        blob = fileItem.fileObj;
      }
      return {
        name: names[i],
        blob: blob
      };
    }));

    const zipBlob = await runWorkerTask('generate_zip', { files: filesPayload });

    // Trigger save download
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'compressed-photos-archive.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    showStatus('ZIP downloaded successfully!', 'success');
  } catch (err) {
    console.error("ZIP packaging error: ", err);
    showStatus(`Failed compiling ZIP: ${err.message}`, 'error');
  } finally {
    downloadZipBtn.disabled = false;
  }
});

// Per-image report as CSV. It stays on this device: a local download.
downloadReportBtn.addEventListener('click', () => {
  const csv = toCsv(reportRows(state.files));
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'compression-report.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Revoke all created URLs and empty files list
restartBtn.addEventListener('click', () => {
  state.files.forEach(f => {
    if (f.originalUrl) URL.revokeObjectURL(f.originalUrl);
    if (f.compressedUrl) URL.revokeObjectURL(f.compressedUrl);
    if (f.filmstripDom) f.filmstripDom.remove();
    if (f.activeWorkerTaskId !== undefined && f.activeWorkerTaskId !== null) {
      cancelWorkerTask(f.activeWorkerTaskId);
    }
  });
  state.files = [];
  state.currentIndex = 0;
  ui.isToastDismissed = false;
  queueBox.style.display = 'none';
  renderQueue();
  hideStatus();
  switchView('upload');
});
