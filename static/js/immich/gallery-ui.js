// Immich library gallery (A03): filters, paging, a windowed grid, lazy
// thumbnails, selection and the details drawer. Read only: every request is a
// search or a read. Server text is only ever set with textContent.
import { immich } from './client.js';
import {
  DEFAULT_FILTERS, SORTS, buildSearch, applyLocal, hasLocalNarrowing, GalleryIndex, Selection,
} from './gallery-model.js';
import { formatBytes } from '../format.js';
import { importAssets, LARGE_IMPORT_BYTES } from './source-adapter.js';
import { handleUploadQueue } from '../upload.js';
import { switchView } from '../views.js';
import { state as appState } from '../state.js';
import { metadataAvailable, onServerInfo } from './server-status.js';
import { readEmbeddedMetadata } from '../metadata/read.js';
import { renderMessage, renderMetadata } from '../metadata/panel.js';
import { scanMetadata, scanResult } from './metadata-scan.js';
import { scopeOf } from './replace-plan.js';

let serverInfo = null;
onServerInfo(info => {
  serverInfo = info;
  for (const node of document.querySelectorAll('[data-needs-metadata]')) node.hidden = !metadataAvailable(info);
});

const $ = id => document.getElementById(id);
const grid = $('gallery-grid');
const inner = $('gallery-grid-inner');
const statusEl = $('gallery-status');
const localNote = $('gallery-local-note');
const filterForm = $('gallery-filter-form');
const sortSelect = $('gallery-sort');
const albumSelect = $('gallery-album');
const loadAllBtn = $('gallery-load-all-btn');
const details = $('gallery-details');
const detailsBody = $('gallery-details-body');
const selectionSummary = $('gallery-selection-summary');

const CARD_MIN_WIDTH = 180;
const ROW_HEIGHT = 222;
const BUFFER_ROWS = 2;
const THUMB_CONCURRENCY = 6;
const THUMB_CACHE_MAX = 400;

let me = null;
let filters = { ...DEFAULT_FILTERS };
let sortKey = 'size-desc';
let serverKey = '';
let index = new GalleryIndex();
let shown = [];
let shownIds = new Set();
const selection = new Selection();
let generation = 0;
// controller: the current search and its thumbnails. sessionController: requests
// that outlive a filter change (albums, details), cancelled on disconnect.
let controller = null;
let sessionController = null;
let loading = false;
let loadingAll = false;
let opened = false;
let loadError = null;
// M02b: id -> { item, status, fields, message } for every original compared
// with Immich in this session. view: 'library' or 'scanned'.
const scans = new Map();
let view = 'library';

// --- Thumbnails --------------------------------------------------------------

const thumbs = new Map(); // id -> object URL, in least recently used order
const thumbQueue = [];
const thumbPending = new Set();
let thumbActive = 0;

function rememberThumb(id, url) {
  thumbs.delete(id);
  thumbs.set(id, url);
  if (thumbs.size <= THUMB_CACHE_MAX) return;
  for (const [oldId, oldUrl] of thumbs) {
    if (thumbs.size <= THUMB_CACHE_MAX) break;
    if (cards.has(oldId)) continue;
    URL.revokeObjectURL(oldUrl);
    thumbs.delete(oldId);
  }
}

function requestThumb(id) {
  if (thumbs.has(id) || thumbPending.has(id)) return;
  thumbPending.add(id);
  thumbQueue.push(id);
  pumpThumbs();
}

function pumpThumbs() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const id = thumbQueue.shift();
    // A card scrolled away before its turn: skip it.
    if (!cards.has(id)) {
      thumbPending.delete(id);
      continue;
    }
    thumbActive++;
    const gen = generation;
    immich.thumbnail(id, 'thumbnail', { signal: controller?.signal })
      .then(blob => {
        if (gen !== generation) return;
        const url = URL.createObjectURL(blob);
        rememberThumb(id, url);
        const img = cards.get(id)?.querySelector('img');
        if (img) img.src = url;
      })
      .catch(() => {
        const img = cards.get(id)?.querySelector('img');
        if (img) img.alt = 'Thumbnail not available';
      })
      .finally(() => {
        thumbActive--;
        thumbPending.delete(id);
        pumpThumbs();
      });
  }
}

function clearThumbs() {
  for (const url of thumbs.values()) URL.revokeObjectURL(url);
  thumbs.clear();
  thumbQueue.length = 0;
  thumbPending.clear();
}

// --- Grid --------------------------------------------------------------------

const cards = new Map(); // id -> element currently in the grid

function dateText(iso) {
  // localDateTime is the local wall-clock time written as if it were UTC.
  return iso ? iso.slice(0, 16).replace('T', ' ') : 'Date unknown';
}

const BADGE_TEXT = {
  favorite: 'Favorite', archived: 'Archived', edited: 'Edited', external: 'External',
  'live-photo': 'Live', stack: 'Stack', 'not-owner': 'Shared', unsupported: 'Unsupported',
};

function buildCard(item) {
  const card = document.createElement('div');
  card.className = 'gallery-card';
  card.setAttribute('role', 'listitem');
  card.dataset.assetId = item.id;

  const frame = document.createElement('div');
  frame.className = 'gallery-card-frame';

  const box = document.createElement('input');
  box.type = 'checkbox';
  box.setAttribute('aria-label', `Select ${item.name}`);
  box.addEventListener('click', e => onSelect(item, box.checked, e.shiftKey));

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'gallery-card-open';
  open.addEventListener('click', () => openDetails(item));

  const img = document.createElement('img');
  img.className = 'gallery-thumb';
  img.alt = '';
  img.decoding = 'async';
  if (thumbs.has(item.id)) {
    img.src = thumbs.get(item.id);
    rememberThumb(item.id, thumbs.get(item.id));
  }

  const text = document.createElement('div');
  text.className = 'gallery-card-text';
  const name = document.createElement('div');
  name.className = 'gallery-card-name';
  name.textContent = item.name;
  name.title = item.name;
  const line1 = document.createElement('div');
  line1.textContent = `${item.bytes === null ? 'Size unknown' : formatBytes(item.bytes)} · ${item.format}`;
  const line2 = document.createElement('div');
  line2.textContent = `${item.width && item.height ? `${item.width} × ${item.height}` : 'Size in pixels unknown'}${item.durationMs ? ` · ${Math.round(item.durationMs / 1000)} s` : ''}`;
  const line3 = document.createElement('div');
  line3.textContent = dateText(item.taken);
  text.append(name, line1, line2, line3);
  // The accessible name is the visible text after a hidden prefix, so voice
  // control users can say what they see.
  const prefix = document.createElement('span');
  prefix.className = 'sr-only';
  prefix.textContent = 'Details: ';
  open.append(prefix, img, text);

  const badges = document.createElement('div');
  badges.className = 'gallery-badges';
  fillBadges(badges, item);

  frame.append(box, open, badges);
  card.append(frame);
  return card;
}

function fillBadges(container, item) {
  const badge = (text, warning, title) => {
    const span = document.createElement('span');
    span.className = `gallery-badge${warning ? ' is-warning' : ''}`;
    span.textContent = text;
    if (title) span.title = title;
    return span;
  };
  const badges = item.badges.map(b => badge(BADGE_TEXT[b] || b, b === 'unsupported' || b === 'not-owner'));
  // Shown only after the original was downloaded and compared.
  const scan = scans.get(item.id);
  if (scan?.status === 'mismatch') badges.push(badge('Metadata mismatch', true, `Differs from Immich: ${scan.fields.join(', ')}`));
  container.replaceChildren(...badges);
}

function layout() {
  const width = grid.clientWidth || CARD_MIN_WIDTH;
  const columns = Math.max(1, Math.floor(width / CARD_MIN_WIDTH));
  return { columns, cardWidth: width / columns, rows: Math.ceil(shown.length / columns) };
}

function renderGrid() {
  const { columns, cardWidth, rows } = layout();
  inner.style.height = `${rows * ROW_HEIGHT}px`;
  inner.dataset.count = String(shown.length);
  const firstRow = Math.max(0, Math.floor(grid.scrollTop / ROW_HEIGHT) - BUFFER_ROWS);
  const lastRow = Math.min(rows - 1, Math.ceil((grid.scrollTop + grid.clientHeight) / ROW_HEIGHT) + BUFFER_ROWS);
  const wanted = new Set();
  for (let r = firstRow; r <= lastRow; r++) {
    for (let c = 0; c < columns; c++) {
      const i = r * columns + c;
      if (i >= shown.length) break;
      const item = shown[i];
      wanted.add(item.id);
      let card = cards.get(item.id);
      if (!card) {
        card = buildCard(item);
        cards.set(item.id, card);
        inner.append(card);
        requestThumb(item.id);
      }
      card.style.top = `${r * ROW_HEIGHT}px`;
      card.style.left = `${c * cardWidth}px`;
      card.style.width = `${cardWidth}px`;
      card.style.height = `${ROW_HEIGHT}px`;
      const selected = selection.has(item.id);
      card.classList.toggle('is-selected', selected);
      card.querySelector('input').checked = selected;
    }
  }
  for (const [id, card] of cards) {
    if (wanted.has(id)) continue;
    // Keep a focused card, so keyboard users do not lose their place.
    if (card.contains(document.activeElement)) continue;
    card.remove();
    cards.delete(id);
  }

  let empty = inner.querySelector('.gallery-empty');
  if (!shown.length && !loading) {
    if (!empty) {
      empty = document.createElement('p');
      empty.className = 'gallery-empty';
      inner.append(empty);
    }
    empty.textContent = view === 'scanned'
      ? (scans.size ? 'No scanned photo matches the filters.' : 'No photo scanned yet. Select photos in the library and choose Scan metadata.')
      : index.items.length
        ? 'No loaded asset matches the format, file name, protection or metadata filters.'
        : 'No asset matches these filters.';
  } else {
    empty?.remove();
  }

  // Near the end: fetch the next page.
  if (view === 'library' && !index.done && !loading && !loadError && lastRow >= rows - 3) loadNextPage();
}

let frameRequested = false;
function scheduleRender() {
  if (frameRequested) return;
  frameRequested = true;
  requestAnimationFrame(() => {
    frameRequested = false;
    renderGrid();
  });
}
grid.addEventListener('scroll', scheduleRender, { passive: true });
new ResizeObserver(scheduleRender).observe(grid);

function clearGrid() {
  for (const card of cards.values()) card.remove();
  cards.clear();
  inner.querySelector('.gallery-empty')?.remove();
  inner.style.height = '0px';
}

// --- Status, selection bar ---------------------------------------------------

function renderStatus() {
  loadAllBtn.hidden = view === 'scanned';
  if (view === 'scanned') {
    const count = s => [...scans.values()].filter(r => r.status === s).length;
    statusEl.textContent = `${scans.size.toLocaleString()} scanned: ${count('mismatch')} with a mismatch, ${count('match')} matching, ${count('failed')} not read. Showing ${shown.length.toLocaleString()}.`;
    localNote.hidden = false;
    localNote.textContent = 'Only the format, file name, protection and metadata filters apply here. The list is kept until you disconnect.';
    return;
  }
  const loaded = index.items.length.toLocaleString();
  let text;
  if (loadError) text = `Loading stopped: ${loadError}`;
  else if (loading && !index.pages) text = 'Loading…';
  else if (index.done) text = `All ${loaded} matching assets loaded. Showing ${shown.length.toLocaleString()}.`;
  else text = `${loaded} assets loaded so far${loading ? ', loading more…' : '. More load as you scroll.'} Showing ${shown.length.toLocaleString()}.`;
  statusEl.textContent = text;
  if (loadError) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'immich-secondary-btn';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => {
      loadError = null;
      loadNextPage();
    });
    statusEl.append(' ', retry);
  }

  const local = hasLocalNarrowing(filters, sortKey) && !index.done;
  localNote.hidden = !local;
  localNote.textContent = local
    ? `The format, file name, protection and metadata filters${SORTS[sortKey].local ? ', and this sort,' : ''} apply to the ${loaded} assets loaded so far, not the whole library. Use Load all for library-wide results.`
    : '';
  loadAllBtn.disabled = index.done;
  loadAllBtn.textContent = loadingAll ? 'Stop loading' : 'Load all';
  if (loadingAll) loadAllBtn.disabled = false;
}

function renderSelection() {
  const open = appState.files.length;
  $('gallery-return-btn').hidden = !open;
  $('gallery-return-btn').textContent = `Return to compressor (${open.toLocaleString()})`;
  const s = selection.summary(shownIds);
  openBtn.disabled = importing || s.count - s.unsupported === 0;
  scanBtn.disabled = !!scanController || s.count - s.unsupported === 0;
  $('gallery-clear-selection-btn').disabled = !s.count;
  $('gallery-deselect-unsupported-btn').hidden = !s.unsupported;
  if (!s.count) {
    selectionSummary.textContent = 'Nothing selected';
    return;
  }
  const parts = [`${s.count.toLocaleString()} selected`, formatBytes(s.bytes)];
  if (s.unknown) parts.push(`${s.unknown} with unknown size`);
  if (s.hidden) parts.push(`${s.hidden} hidden by filters`);
  if (s.unsupported) parts.push(`${s.unsupported} unsupported`);
  selectionSummary.textContent = parts.join(' · ');
}

function onSelect(item, on, shift) {
  if (shift) selection.range(shown, item, on);
  else selection.toggle(item, on);
  renderSelection();
  renderGrid();
}

$('gallery-select-shown-btn').addEventListener('click', () => {
  selection.addAll(shown);
  renderSelection();
  renderGrid();
});
$('gallery-deselect-unsupported-btn').addEventListener('click', () => {
  selection.removeWhere(item => !item.supported);
  renderSelection();
  renderGrid();
});
$('gallery-clear-selection-btn').addEventListener('click', () => {
  selection.clear();
  renderSelection();
  renderGrid();
});

// --- Download into the compressor (A04) ---------------------------------------

const openBtn = $('gallery-open-btn');
const importBox = $('gallery-import');
const importStatus = $('gallery-import-status');
const importProgress = $('gallery-import-progress');
const importFailures = $('gallery-import-failures');
const importCancelBtn = $('gallery-import-cancel-btn');
const importContinueBtn = $('gallery-import-continue-btn');
const importCloseBtn = $('gallery-import-close-btn');
let importing = false;
let importController = null;
let importFirstId = null;

function showImportEnd(text, { canContinue }) {
  importStatus.textContent = text;
  importProgress.hidden = true;
  importCancelBtn.hidden = true;
  importContinueBtn.hidden = !canContinue;
  importCloseBtn.hidden = false;
}

function openCompressorAt(fileId) {
  const i = appState.files.findIndex(f => f.id === fileId);
  appState.currentIndex = i === -1 ? 0 : i;
  switchView('wizard');
}

openBtn.addEventListener('click', async () => {
  if (importing) return;
  const items = [...selection.items.values()];
  const supported = items.filter(i => i.supported);
  if (!supported.length) return;
  const total = supported.reduce((sum, i) => sum + (i.bytes ?? 0), 0);
  if (total > LARGE_IMPORT_BYTES
    && !confirm(`These originals total ${formatBytes(total)}. The browser keeps them all in memory, which may make it slow or close the tab. Continue?`)) return;

  importing = true;
  importController = new AbortController();
  importFirstId = null;
  renderSelection();
  importBox.hidden = false;
  importFailures.replaceChildren();
  importProgress.hidden = false;
  importProgress.max = supported.length;
  importProgress.value = 0;
  importCancelBtn.hidden = false;
  importContinueBtn.hidden = true;
  importCloseBtn.hidden = true;
  importStatus.textContent = `Downloading and verifying 0 of ${supported.length.toLocaleString()} originals…`;

  try {
    const result = await importAssets(items, {
      signal: importController.signal,
      serverVersion: immich.state().version ?? null,
      scope: scopeOf(immich.state()),
      onProgress: ({ done, total: count, failed }) => {
        importProgress.value = done;
        importStatus.textContent = `Downloading and verifying ${done.toLocaleString()} of ${count.toLocaleString()} originals…${failed ? ` ${failed} failed.` : ''}`;
      },
    });
    const { added } = await handleUploadQueue(result.entries, { quiet: true });
    importFirstId = added[0] ?? null;
    // Photos that are in the compressor now are not downloaded again when the
    // user comes back for more.
    const inCompressor = new Set(appState.files.map(f => f.source?.assetId));
    selection.removeWhere(item => inCompressor.has(item.id));
    renderGrid();
    for (const f of result.failed) {
      const li = document.createElement('li');
      li.textContent = `${f.name}: ${f.message}`;
      importFailures.append(li);
    }
    const already = result.entries.length - added.length;
    const parts = [`${added.length.toLocaleString()} ${added.length === 1 ? 'original' : 'originals'} verified and added to the compressor.`];
    if (already > 0) parts.push(`${already} ${already === 1 ? 'was' : 'were'} already in it.`);
    if (result.failed.length) parts.push(`${result.failed.length} failed and ${result.failed.length === 1 ? 'was' : 'were'} not added:`);
    if (result.skipped.length) parts.push(`${result.skipped.length} unsupported ${result.skipped.length === 1 ? 'item was' : 'items were'} skipped.`);
    if (!result.failed.length && added.length) {
      importBox.hidden = true;
      openCompressorAt(importFirstId);
    } else {
      showImportEnd(parts.join(' '), { canContinue: appState.files.length > 0 });
    }
  } catch (err) {
    if (err?.name === 'AbortError') showImportEnd('Download cancelled. Nothing was added to the compressor.', { canContinue: appState.files.length > 0 });
    else showImportEnd(`The download stopped: ${err?.message || err}`, { canContinue: false });
  } finally {
    importing = false;
    importController = null;
    renderSelection();
  }
});

importCancelBtn.addEventListener('click', () => importController?.abort());
importContinueBtn.addEventListener('click', () => {
  importBox.hidden = true;
  openCompressorAt(importFirstId);
});
importCloseBtn.addEventListener('click', () => { importBox.hidden = true; });

// --- Metadata scan (M02b) ------------------------------------------------------

const scanBtn = $('gallery-scan-btn');
const scanBox = $('gallery-scan');
const scanStatus = $('gallery-scan-status');
const scanProgress = $('gallery-scan-progress');
const scanFailures = $('gallery-scan-failures');
const scanCancelBtn = $('gallery-scan-cancel-btn');
const scanShowBtn = $('gallery-scan-show-btn');
const scanCloseBtn = $('gallery-scan-close-btn');
const viewButtons = { library: $('gallery-view-library'), scanned: $('gallery-view-scanned') };
let scanController = null;

function recordScan(result) {
  scans.set(result.item.id, result);
  const badges = cards.get(result.item.id)?.querySelector('.gallery-badges');
  if (badges) fillBadges(badges, result.item);
  renderViewButtons();
  // The list itself changes only where it depends on the comparisons.
  if (view === 'scanned' || filters.metadata !== 'any') {
    recompute();
    renderStatus();
    renderSelection();
    renderGrid();
  }
}

function renderViewButtons() {
  for (const [name, button] of Object.entries(viewButtons)) button.setAttribute('aria-pressed', String(view === name));
  viewButtons.scanned.textContent = `Scanned (${scans.size.toLocaleString()})`;
}

function showView(name) {
  view = name;
  renderViewButtons();
  recompute();
  clearGrid();
  grid.scrollTop = 0;
  renderStatus();
  renderSelection();
  renderGrid();
}
for (const [name, button] of Object.entries(viewButtons)) button.addEventListener('click', () => showView(name));

scanBtn.addEventListener('click', async () => {
  if (scanController) return;
  const items = [...selection.items.values()].filter(i => i.supported);
  if (!items.length) return;
  const total = items.reduce((sum, i) => sum + (i.bytes ?? 0), 0);
  if (total > LARGE_IMPORT_BYTES
    && !confirm(`The scan downloads ${items.length.toLocaleString()} originals, ${formatBytes(total)} in total. None is kept. Continue?`)) return;

  const run = new AbortController();
  scanController = run;
  renderSelection();
  scanBox.hidden = false;
  scanFailures.replaceChildren();
  scanProgress.hidden = false;
  scanProgress.max = items.length;
  scanProgress.value = 0;
  scanCancelBtn.hidden = false;
  scanShowBtn.hidden = true;
  scanCloseBtn.hidden = true;
  let last = null;
  let end;
  try {
    await scanMetadata(items, {
      signal: run.signal,
      onResult: r => {
        recordScan(r);
        if (r.status !== 'failed') return;
        const li = document.createElement('li');
        li.textContent = `${r.item.name}: ${r.message}`;
        scanFailures.append(li);
      },
      onProgress: p => {
        last = p;
        scanProgress.value = p.done;
        scanStatus.textContent = `Comparing metadata: ${p.done.toLocaleString()} of ${p.total.toLocaleString()} photos…`;
      },
    });
    end = 'Scan finished.';
  } catch (err) {
    end = err?.name === 'AbortError' ? 'Scan cancelled.' : `The scan stopped: ${err?.message || err}.`;
  }
  if (scanController !== run) return; // disconnected
  scanController = null;
  scanStatus.textContent = `${end} ${last.done.toLocaleString()} of ${last.total.toLocaleString()} compared: ${last.mismatch} with a mismatch, ${last.match} matching, ${last.failed} not read. Nothing was changed in Immich.`;
  scanProgress.hidden = true;
  scanCancelBtn.hidden = true;
  scanShowBtn.hidden = !last.done;
  scanCloseBtn.hidden = false;
  renderSelection();
});
scanCancelBtn.addEventListener('click', () => scanController?.abort());
scanShowBtn.addEventListener('click', () => {
  scanBox.hidden = true;
  showView('scanned');
  viewButtons.scanned.focus();
});
scanCloseBtn.addEventListener('click', () => { scanBox.hidden = true; });

// --- Loading -----------------------------------------------------------------

function recompute() {
  shown = view === 'scanned'
    ? applyLocal([...scans.values()].map(s => s.item), filters, sortKey, scans)
    : applyLocal(index.items, filters, sortKey, scans);
  if (view === 'scanned' && SORTS[sortKey]?.scanned) shown.sort(SORTS[sortKey].scanned);
  shownIds = new Set(shown.map(i => i.id));
}

async function loadNextPage() {
  if (loading || index.done || !immich.connected) return;
  loading = true;
  renderStatus();
  const gen = generation;
  try {
    const page = await immich.search(buildSearch(filters, sortKey, index.cursor), { signal: controller.signal });
    if (gen !== generation) return;
    index.append(page, me);
    loadError = null;
  } catch (err) {
    if (gen !== generation || err?.name === 'AbortError') return;
    loadError = err.message || String(err);
    loadingAll = false;
  } finally {
    if (gen === generation) loading = false;
  }
  recompute();
  renderStatus();
  renderSelection();
  renderGrid();
  if (loadingAll && !index.done && gen === generation) loadNextPage();
  else if (loadingAll) {
    loadingAll = false;
    renderStatus();
  }
}

function startQuery() {
  generation++;
  controller?.abort();
  controller = new AbortController();
  index = new GalleryIndex();
  loading = false;
  loadingAll = false;
  loadError = null;
  serverKey = JSON.stringify(buildSearch(filters, sortKey));
  thumbQueue.length = 0;
  thumbPending.clear();
  clearGrid();
  grid.scrollTop = 0;
  recompute();
  renderStatus();
  loadNextPage();
}

// Runs the server query again only when the server part changed.
function refresh() {
  if (JSON.stringify(buildSearch(filters, sortKey)) !== serverKey) {
    startQuery();
    return;
  }
  recompute();
  clearGrid();
  renderStatus();
  renderSelection();
  renderGrid();
}

loadAllBtn.addEventListener('click', () => {
  if (loadingAll) {
    loadingAll = false;
    renderStatus();
    return;
  }
  loadingAll = true;
  renderStatus();
  if (!loading) loadNextPage();
});

// --- Filters and sort ----------------------------------------------------------

for (const [key, sort] of Object.entries(SORTS)) {
  sortSelect.append(new Option(sort.label, key));
}
sortSelect.value = sortKey;
sortSelect.addEventListener('change', () => {
  sortKey = sortSelect.value;
  refresh();
});

function readFilters() {
  const data = new FormData(filterForm);
  return {
    media: data.get('media'),
    albumIds: [...albumSelect.selectedOptions].map(o => o.value),
    noAlbum: data.has('noAlbum'),
    minMB: data.get('minMB') || '',
    maxMB: data.get('maxMB') || '',
    takenFrom: data.get('takenFrom') || '',
    takenTo: data.get('takenTo') || '',
    favorite: data.has('favorite'),
    includeArchived: data.has('includeArchived'),
    formats: data.getAll('formats'),
    filename: data.get('filename') || '',
    excludeProtected: data.has('excludeProtected'),
    metadata: data.get('metadata') || 'any',
  };
}

filterForm.addEventListener('submit', e => {
  e.preventDefault();
  filters = readFilters();
  refresh();
});
filterForm.addEventListener('reset', () => {
  // The browser resets the fields after this event.
  setTimeout(() => {
    filters = readFilters();
    refresh();
  });
});

async function loadAlbums() {
  albumSelect.replaceChildren();
  try {
    const albums = await immich.albums({ signal: sessionController.signal });
    if (!opened) return;
    albums.sort((a, b) => a.albumName.localeCompare(b.albumName));
    for (const al of albums) {
      const option = new Option(`${al.albumName} (${al.assetCount})${al.shared ? ', shared' : ''}`, al.id);
      albumSelect.append(option);
    }
    if (!albums.length) {
      const none = new Option('No albums', '');
      none.disabled = true;
      albumSelect.append(none);
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
    const failed = new Option('Albums could not be loaded', '');
    failed.disabled = true;
    albumSelect.append(failed);
  }
}

// --- Details drawer -------------------------------------------------------------

let detailsGen = 0;
let previewUrl = null;

function closeDetails() {
  detailsGen++;
  details.hidden = true;
  detailsBody.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  scheduleRender();
}
$('gallery-details-close').addEventListener('click', closeDetails);

function factList(rows) {
  const dl = document.createElement('dl');
  for (const [term, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = value;
    dl.append(dt, dd);
  }
  return dl;
}

function heading(text) {
  const h = document.createElement('h4');
  h.textContent = text;
  return h;
}

function list(items, empty) {
  const ul = document.createElement('ul');
  for (const text of items.length ? items : [empty]) {
    const li = document.createElement('li');
    li.textContent = text;
    ul.append(li);
  }
  return ul;
}

// M02: download the original, read its metadata with ExifTool on the photo
// server, and compare it with Immich's values. Read only.
function metadataSection(item, asset, gen) {
  const box = document.createElement('div');
  box.className = 'gallery-metadata';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'immich-secondary-btn';
  button.textContent = 'Inspect embedded metadata';
  const result = document.createElement('div');
  result.setAttribute('aria-live', 'polite');
  button.addEventListener('click', async () => {
    button.disabled = true;
    renderMessage(result, 'Downloading and checking the original…');
    try {
      const signal = sessionController?.signal;
      const r = await immich.original(item.id, { checksum: item.checksum, bytes: item.bytes, mime: item.mime }, { signal });
      if (gen !== detailsGen) return;
      if (!r.ok) {
        renderMessage(result, `The original could not be downloaded: ${r.message || r.code}`, 'field-note metadata-error');
        return;
      }
      renderMessage(result, 'Reading the metadata on the photo server…');
      const read = await readEmbeddedMetadata(r.blob, { signal });
      if (gen !== detailsGen) return;
      const rows = renderMetadata(result, read, { asset, caption: 'The original file next to Immich\'s values' });
      recordScan({ item, message: null, ...scanResult(rows) });
      button.hidden = true;
    } catch (err) {
      if (gen !== detailsGen || err?.name === 'AbortError') return;
      renderMessage(result, `The metadata could not be read: ${err.message}`, 'field-note metadata-error');
    } finally {
      button.disabled = false;
    }
  });
  box.append(button, result);
  return [heading('Embedded metadata'), box];
}

async function openDetails(item) {
  const gen = ++detailsGen;
  details.hidden = false;
  scheduleRender();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  const note = document.createElement('p');
  note.className = 'field-note';
  note.textContent = 'Loading details…';
  detailsBody.replaceChildren(note);

  const signal = sessionController?.signal;
  const [asset, albums, preview] = await Promise.allSettled([
    immich.asset(item.id, { signal }),
    immich.albums({ assetId: item.id, signal }),
    immich.thumbnail(item.id, 'preview', { signal }),
  ]);
  if (gen !== detailsGen) return;

  const parts = [];
  const img = document.createElement('img');
  img.className = 'gallery-details-preview';
  img.alt = `Preview of ${item.name}`;
  if (preview.status === 'fulfilled') {
    previewUrl = URL.createObjectURL(preview.value);
    img.src = previewUrl;
  }
  parts.push(img);

  if (asset.status !== 'fulfilled') {
    const p = document.createElement('p');
    p.className = 'field-note';
    p.textContent = `Details could not be loaded: ${asset.reason?.message || asset.reason}`;
    detailsBody.replaceChildren(...parts, p);
    return;
  }
  const a = asset.value;
  const exif = a.exifInfo || {};
  const gps = Number.isFinite(exif.latitude) && Number.isFinite(exif.longitude)
    ? `${exif.latitude.toFixed(5)}, ${exif.longitude.toFixed(5)}` : 'None';

  parts.push(factList([
    ['File name', a.originalFileName],
    ['Format', `${item.format} (${a.originalMimeType || 'type unknown'})`],
    ['File size', item.bytes === null ? 'Unknown' : `${formatBytes(item.bytes)} (${item.bytes.toLocaleString()} bytes)`],
    ['Pixels', item.width && item.height ? `${item.width} × ${item.height}` : 'Unknown'],
    ['Taken', `${dateText(a.localDateTime)}${exif.timeZone ? ` (${exif.timeZone})` : ', time zone unknown'}`],
    ['Location', gps],
    ['Description', exif.description || 'None'],
    ['Rating', exif.rating === null || exif.rating === undefined ? 'None' : `${exif.rating} of 5`],
    ['Favorite', a.isFavorite ? 'Yes' : 'No'],
    ['Visibility', a.visibility],
    ['Asset ID', a.id],
  ]));

  parts.push(heading('Albums'));
  parts.push(albums.status === 'fulfilled'
    ? list(albums.value.map(al => al.albumName), 'In no album')
    : list([], 'Could not be loaded'));
  parts.push(heading('Tags'));
  parts.push(Array.isArray(a.tags) ? list(a.tags.map(t => t.value), 'No tags') : list([], 'Not included in the response'));
  parts.push(heading('Compression'));
  parts.push(list(item.protection.map(r => r.label), 'No known reason to keep it out of compression. Faces are not checked in this version.'));
  if (metadataAvailable(serverInfo) && item.supported) parts.push(...metadataSection(item, a, gen));
  const readOnly = document.createElement('p');
  readOnly.className = 'field-note';
  readOnly.textContent = 'Nothing in this view changes Immich.';
  parts.push(readOnly);
  detailsBody.replaceChildren(...parts);
}

// --- Open and close -------------------------------------------------------------

export function openGallery() {
  const s = immich.state();
  if (!s.connected) return;
  $('gallery-connection').textContent = `Connected to ${s.server} as ${s.account.email} · Immich ${s.version} · ${s.mode === 'replace' ? 'Can replace originals' : 'Read only'}`;
  $('gallery-connection').title = $('gallery-connection').textContent;
  if (opened) {
    renderSelection();
    scheduleRender();
    return;
  }
  opened = true;
  sessionController = new AbortController();
  me = s.account.id;
  filters = { ...DEFAULT_FILTERS };
  sortKey = 'size-desc';
  sortSelect.value = sortKey;
  filterForm.reset();
  startQuery();
  loadAlbums();
  renderSelection();
}

// Shows what was added to Immich, or changed there, since the last query.
$('gallery-refresh-btn').addEventListener('click', async () => {
  startQuery();
  await loadAlbums();
  for (const o of albumSelect.options) o.selected = filters.albumIds.includes(o.value);
});

// Photos were added to Immich or moved to its trash by the app.
document.addEventListener('librarychange', () => {
  if (opened && view === 'library') startQuery();
});

// Drops every piece of library data this page holds.
export function closeGallery() {
  generation++;
  controller?.abort();
  controller = null;
  importController?.abort();
  importBox.hidden = true;
  scanController?.abort();
  scanController = null;
  scanBox.hidden = true;
  scanStatus.textContent = '';
  scanFailures.replaceChildren();
  scans.clear();
  view = 'library';
  renderViewButtons();
  sessionController?.abort();
  sessionController = null;
  opened = false;
  me = null;
  index = new GalleryIndex();
  shown = [];
  shownIds = new Set();
  selection.clear();
  loading = false;
  loadingAll = false;
  loadError = null;
  closeDetails();
  clearGrid();
  clearThumbs();
  albumSelect.replaceChildren();
  statusEl.textContent = '';
  localNote.hidden = true;
  $('gallery-connection').textContent = '';
  renderSelection();
}
