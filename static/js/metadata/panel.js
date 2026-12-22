// Draws the metadata comparison (M02): one row per field, the file's value,
// Immich's value when there is one, and a status. Read only: nothing here
// offers to change a value; that comes with the writer (M03).
import { compareMetadata, normalizeEmbedded, normalizeImmich, STATUS_TEXT } from './normalize.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function valueCell(field, missingText, label) {
  const td = el('td');
  // Shown before the value when the table is stacked in a narrow space.
  td.dataset.label = label;
  if (field?.unknown) {
    td.append(el('span', 'metadata-missing', field.display || 'Unknown'));
  } else if (field && field.value !== null && field.display) {
    td.textContent = field.display;
  } else if (field?.display) {
    // A field with no value but something to say, such as "None, shown as sRGB".
    td.append(el('span', 'metadata-missing', field.display));
  } else {
    td.append(el('span', 'metadata-missing', missingText));
  }
  return td;
}

function rawTags(tags) {
  const keys = Object.keys(tags).sort();
  const details = el('details', 'metadata-raw');
  details.append(el('summary', null, `All tags in the file (${keys.length})`));
  const dl = el('dl', 'metadata-raw-list');
  for (const k of keys) {
    const v = tags[k];
    dl.append(el('dt', null, k), el('dd', null, Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)));
  }
  // The list scrolls, so it takes keyboard focus to be scrolled with keys.
  const scroller = el('div', 'metadata-raw-scroll');
  scroller.tabIndex = 0;
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', 'All tags in the file');
  scroller.append(dl);
  details.append(scroller);
  return details;
}

// read: the /api/metadata/read answer. asset: Immich's asset, or null for a
// local file. Returns the comparison rows too, for tests and callers.
export function renderMetadata(container, read, { asset = null, caption } = {}) {
  const embedded = normalizeEmbedded(read.tags);
  const rows = compareMetadata(embedded, asset ? normalizeImmich(asset) : null);
  const parts = [];

  if (read.warnings?.length) {
    const warn = el('div', 'metadata-warnings');
    warn.append(el('p', null, 'ExifTool found problems in this file:'));
    const ul = el('ul');
    for (const w of read.warnings) ul.append(el('li', null, w));
    warn.append(ul);
    parts.push(warn);
  }

  const table = el('table', 'metadata-table');
  if (caption) table.append(el('caption', null, caption));
  const head = el('tr');
  head.append(el('th', null, 'Field'), el('th', null, 'In the file'));
  if (asset) head.append(el('th', null, 'In Immich'), el('th', null, 'Status'));
  head.querySelectorAll('th').forEach(th => th.setAttribute('scope', 'col'));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    tr.dataset.field = row.id;
    if (row.status) tr.dataset.status = row.status;
    const th = el('th', null, row.label);
    th.setAttribute('scope', 'row');
    tr.append(th, valueCell(row.file, 'Not in the file', 'In the file'));
    if (asset) {
      tr.append(valueCell(row.immich, 'Not in Immich', 'In Immich'));
      const status = el('td');
      status.dataset.label = 'Status';
      status.append(el('span', `metadata-badge is-${row.status}`, STATUS_TEXT[row.status] || ''));
      tr.append(status);
    }
    if (row.file.conflict) tr.dataset.fileConflict = 'true';
    tbody.append(tr);
    if (row.notes.length) {
      const noteRow = el('tr', 'metadata-note-row');
      const td = el('td', 'metadata-note', row.notes.join(' '));
      td.colSpan = asset ? 4 : 2;
      noteRow.append(td);
      tbody.append(noteRow);
    }
  }
  table.append(thead, tbody);
  const scroll = el('div', 'metadata-table-scroll');
  scroll.append(table);
  parts.push(scroll);
  if (read.imageDataSha256) parts.push(el('p', 'field-note metadata-hash', `Image data SHA-256: ${read.imageDataSha256}`));
  parts.push(rawTags(read.tags));
  container.replaceChildren(...parts);
  return rows;
}

export function renderMessage(container, text, className = 'field-note') {
  container.replaceChildren(el('p', className, text));
}
