// The "Embedded metadata" section under the viewer (M02, M03). Server mode
// with ExifTool only. It reads the original file when the section is open,
// compares it with Immich's values for a photo from Immich, and lets the
// user change fields in the compressed photo. The compressor writes the
// plan (wizard.js, getOrCompressItem); this section shows the result.
import { immich } from '../immich/client.js';
import { metadataAvailable, onServerInfo } from '../immich/server-status.js';
import { readEmbeddedMetadata } from './read.js';
import { renderMessage, renderMetadata } from './panel.js';
import { normalizeEmbedded } from './normalize.js';
import { renderChoices, renderWriteStatus } from './choices.js';

const STORAGE_KEY = 'compressor-metadata-open';
const details = document.getElementById('metadata-panel');
const body = document.getElementById('metadata-panel-body');
const summaryBadge = document.getElementById('metadata-panel-badge');

let current = null;
let generation = 0;
let available = false;
// Set by the compressor: called with (fileItem, plan or null) when the user
// applies or discards changes.
let planHandler = () => {};

export function onPlanChange(fn) {
  planHandler = fn;
}

// Changes a photo's plan the way "Apply changes" does.
export const setPlan = (fileItem, plan) => planHandler(fileItem, plan);

export const metadataEditingAvailable = () => available;

details.open = localStorage.getItem(STORAGE_KEY) === 'true';
details.addEventListener('toggle', () => {
  localStorage.setItem(STORAGE_KEY, String(details.open));
  if (details.open && current) show(current);
});

onServerInfo(info => {
  available = metadataAvailable(info);
  details.hidden = !available;
  if (!details.hidden && details.open && current) show(current);
});

// The original's bytes never change, so one read per photo is enough. The
// promise is kept on the queue item and dropped with it.
function embeddedFor(fileItem) {
  if (!fileItem.embeddedMetadata) {
    fileItem.embeddedMetadata = readEmbeddedMetadata(fileItem.fileObj);
    fileItem.embeddedMetadata.catch(() => { fileItem.embeddedMetadata = null; });
  }
  return fileItem.embeddedMetadata;
}

async function immichAssetFor(fileItem) {
  if (fileItem.source?.kind !== 'immich' || !immich.state().connected) return null;
  try {
    return await immich.asset(fileItem.source.assetId);
  } catch {
    return null;
  }
}

// The descriptions a photo has now, Immich's first. Throws when one of them
// cannot be read, so that nobody writes over a description unseen.
export async function currentDescriptions(fileItem) {
  const fromImmich = fileItem.source?.kind === 'immich';
  const [read, asset] = await Promise.all([embeddedFor(fileItem), immichAssetFor(fileItem)]);
  if (fromImmich && !asset) throw new Error('Immich did not give the description it has. Connect to it first.');
  const file = normalizeEmbedded(read.tags).description.sources.map(s => s.display);
  return [asset?.exifInfo?.description ?? '', ...file];
}

function updateBadge(fileItem) {
  const n = fileItem?.metadataPlan ? Object.keys(fileItem.metadataPlan).length : 0;
  summaryBadge.hidden = !n;
  summaryBadge.textContent = n ? `${n} ${n === 1 ? 'change' : 'changes'}` : '';
}

async function show(fileItem) {
  const gen = ++generation;
  renderMessage(body, 'Reading the original file on the photo server…');
  try {
    const [read, asset] = await Promise.all([embeddedFor(fileItem), immichAssetFor(fileItem)]);
    if (gen !== generation) return;
    const fromImmich = fileItem.source?.kind === 'immich';
    const rows = renderMetadata(body, read, {
      asset,
      caption: asset ? 'The original file next to Immich\'s values' : 'The original file',
    });
    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = fromImmich && !asset
      ? 'Read by ExifTool on the photo server. Immich\'s values are not shown because the library is not connected.'
      : 'Read by ExifTool on the photo server. The compressed photo keeps this metadata unless you change fields below.';
    body.prepend(note);

    const status = document.createElement('div');
    status.id = 'metadata-write-status';
    status.setAttribute('role', 'status');
    const form = renderChoices(rows, fileItem.metadataPlan, {
      hasImmich: !!asset,
      onApply: plan => planHandler(fileItem, plan),
    });
    // The choices go above the raw tag list.
    body.querySelector('.metadata-raw').before(form, status);
    renderStatus(fileItem);
  } catch (err) {
    if (gen !== generation) return;
    renderMessage(body, `The metadata could not be read: ${err.message}`, 'field-note metadata-error');
  }
}

// Shows what happened to the photo's plan in its compressed photo. Called
// by the compressor when a candidate is ready or fails.
export function renderStatus(fileItem) {
  updateBadge(fileItem === current ? fileItem : current);
  if (fileItem !== current) return;
  const status = document.getElementById('metadata-write-status');
  if (!status) return;
  const blob = fileItem.compressedBlob;
  renderWriteStatus(status, {
    plan: fileItem.metadataPlan,
    blob,
    error: fileItem.metadataError,
    only: fileItem.metadataOnly,
    originalSize: fileItem.size,
    pending: !fileItem.metadataError && (!blob || !blob.metadata),
  });
}

// Called by the wizard when the photo on screen changes.
export function renderMetadataPanel(fileItem) {
  current = fileItem;
  updateBadge(fileItem);
  if (!fileItem || details.hidden || !details.open) {
    generation++;
    return;
  }
  show(fileItem);
}
