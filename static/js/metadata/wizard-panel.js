// The "Embedded metadata" section under the viewer (M02). Server mode with
// ExifTool only. It reads the original file, never the candidate, and only
// when the section is open. For a photo from Immich it also shows Immich's
// values when the library is still connected.
import { immich } from '../immich/client.js';
import { metadataAvailable, onServerInfo } from '../immich/server-status.js';
import { readEmbeddedMetadata } from './read.js';
import { renderMessage, renderMetadata } from './panel.js';

const STORAGE_KEY = 'compressor-metadata-open';
const details = document.getElementById('metadata-panel');
const body = document.getElementById('metadata-panel-body');

let current = null;
let generation = 0;

details.open = localStorage.getItem(STORAGE_KEY) === 'true';
details.addEventListener('toggle', () => {
  localStorage.setItem(STORAGE_KEY, String(details.open));
  if (details.open && current) show(current);
});

onServerInfo(info => {
  details.hidden = !metadataAvailable(info);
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

async function show(fileItem) {
  const gen = ++generation;
  renderMessage(body, 'Reading the original file on the photo server…');
  try {
    const [read, asset] = await Promise.all([embeddedFor(fileItem), immichAssetFor(fileItem)]);
    if (gen !== generation) return;
    const fromImmich = fileItem.source?.kind === 'immich';
    renderMetadata(body, read, {
      asset,
      caption: asset ? 'The original file next to Immich\'s values' : 'The original file',
    });
    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = fromImmich && !asset
      ? 'Read by ExifTool on the photo server. Immich\'s values are not shown because the library is not connected. Nothing is changed.'
      : 'Read by ExifTool on the photo server. Nothing is changed; the compressor still copies this metadata byte for byte.';
    body.prepend(note);
  } catch (err) {
    if (gen !== generation) return;
    renderMessage(body, `The metadata could not be read: ${err.message}`, 'field-note metadata-error');
  }
}

// Called by the wizard when the photo on screen changes.
export function renderMetadataPanel(fileItem) {
  current = fileItem;
  if (!fileItem || details.hidden || !details.open) {
    generation++;
    return;
  }
  show(fileItem);
}
