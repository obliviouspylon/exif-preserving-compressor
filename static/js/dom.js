// DOM element cache. Module scripts run after the document is parsed, so
// every element below exists when this module is evaluated.
export const views = {
  upload: document.getElementById('view-upload'),
  wizard: document.getElementById('view-wizard'),
  summary: document.getElementById('view-summary'),
  gallery: document.getElementById('view-gallery'),
  replace: document.getElementById('view-replace')
};

export const dropzone = document.getElementById('dropzone');
export const filesInput = document.getElementById('files-input');
export const queueBox = document.getElementById('queue-box');
export const queueList = document.getElementById('queue-list');
export const queueCount = document.getElementById('queue-count');
export const startWizardBtn = document.getElementById('start-wizard-btn');
export const uploadProgressContainer = document.getElementById('upload-progress-container');
export const uploadProgressFill = document.getElementById('upload-progress-fill');
export const uploadProgressLabel = document.getElementById('upload-progress-label');
export const uploadProgressPercent = document.getElementById('upload-progress-percent');

export const wizardStepIndex = document.getElementById('wizard-step-index');
export const wizardFileName = document.getElementById('wizard-file-name');
export const imgOriginal = document.getElementById('img-original');
export const imgCompressed = document.getElementById('img-compressed');
export const sizeOriginal = document.getElementById('size-original');
export const sizeCompressed = document.getElementById('size-compressed');
export const qualitySlider = document.getElementById('wizard-quality-slider');
export const qualityValBadge = document.getElementById('wizard-quality-val');
export const qualityGroup = document.getElementById('quality-control-group');
export const pngInfoGroup = document.getElementById('png-info-group');
export const allowAbove85 = document.getElementById('allow-above-85');
export const qualityCapLabel = document.getElementById('quality-cap');

export const acceptOriginalBtn = document.getElementById('accept-original-btn');
export const acceptMetadataBtn = document.getElementById('accept-metadata-btn');
export const acceptMetadataBadge = document.getElementById('accept-metadata-badge');
export const acceptCompressedBtn = document.getElementById('accept-compressed-btn');
export const acceptOriginalBadge = document.getElementById('accept-original-badge');
export const acceptCompressedBadge = document.getElementById('accept-compressed-badge');
export const acceptAllOptimalBtn = document.getElementById('accept-all-optimal-btn');
export const completeWizardBtn = document.getElementById('complete-wizard-btn');

export const comparisonContainer = document.getElementById('comparison-container');
export const zoomValLabel = document.getElementById('zoom-val');
export const filmstripPending = document.getElementById('filmstrip-pending');
export const filmstripAccepted = document.getElementById('filmstrip-accepted');

export const nextBtn = document.getElementById('next-btn');
export const prevBtn = document.getElementById('prev-btn');

export const statsPercentage = document.getElementById('stats-percentage');
export const statsTotalOrig = document.getElementById('stats-total-orig');
export const statsTotalRes = document.getElementById('stats-total-res');
export const statsTotalSaved = document.getElementById('stats-total-saved');
export const statsCntOrig = document.getElementById('stats-cnt-orig');
export const statsCntComp = document.getElementById('stats-cnt-comp');
export const summaryTableBody = document.getElementById('summary-table-body');
export const downloadZipBtn = document.getElementById('download-zip-btn');
export const restartBtn = document.getElementById('restart-btn');
export const statusBanner = document.getElementById('status-banner');
export const completionToast = document.getElementById('completion-toast');
export const toastCloseBtn = document.getElementById('toast-close-btn');
