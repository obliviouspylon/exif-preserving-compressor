// Source picker and Immich connection form (A02). Server text is only ever
// set with textContent.
import { immich } from './client.js';
import { exifToolText, publishServerInfo, readServerStatus } from './server-status.js';
import { checkVideoTool } from './video-link.js';
import { openGallery, closeGallery } from './gallery-ui.js';
import { switchView } from '../views.js';
import { state } from '../state.js';
import { renderQueue } from '../upload.js';

const SETUP_GUIDE = 'https://github.com/obliviouspylon/exif-preserving-compressor/blob/main/docs/phase3/deployment.md';
// Earlier versions remembered a typed server address under this key.
const OLD_REMEMBER_KEY = 'immich.serverUrl';

const $ = id => document.getElementById(id);
const SOURCES = ['local', 'immich', 'video'];
const tabs = SOURCES.map(s => $(`source-tab-${s}`));
const form = $('immich-connect-form');
const serverText = $('immich-server-address');
const exiftoolGroup = $('immich-exiftool-group');
const exiftoolText = $('immich-exiftool');
const modeNote = $('immich-mode-note');
const keyInput = $('immich-api-key');
const keyToggle = $('immich-key-toggle');
const connectBtn = $('immich-connect-btn');
const result = $('immich-connect-result');
const connectedPanel = $('immich-connected');

// --- Source tabs -----------------------------------------------------------

export function selectSource(which) {
  for (const tab of tabs) {
    const on = tab.id === `source-tab-${which}`;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !on;
  }
  if (which === 'video') checkVideoTool();
  renderReturn();
}

tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => selectSource(SOURCES[i]));
  tab.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowLeft' ? tabs.length - 1 : 1)) % tabs.length;
    selectSource(SOURCES[next]);
    tabs[next].focus();
  });
});

// --- Server mode -----------------------------------------------------------
// Until api/status answers, and in every mode but 'server', the key field and
// the connect button stay disabled.

let serverInfo = { mode: 'checking' };

function setAvailable(on) {
  keyInput.disabled = !on;
  keyToggle.disabled = !on;
  connectBtn.disabled = !on;
}

function renderExifTool(info) {
  const { text, warn } = exifToolText(info.exiftool);
  exiftoolGroup.hidden = !text;
  exiftoolText.textContent = text;
  exiftoolText.classList.toggle('is-warning', warn);
}

function renderMode(info) {
  serverInfo = info;
  const on = info.mode === 'server';
  setAvailable(on);
  tabs[1].dataset.mode = info.mode;
  serverText.textContent = info.immichUrl || 'Not available';
  renderExifTool(info);
  modeNote.hidden = on;
  modeNote.replaceChildren();
  if (on) return;
  const p = document.createElement('span');
  p.textContent = info.mode === 'checking' ? 'Checking for the photo server…' : info.message;
  modeNote.append(p);
  if (info.mode !== 'checking') {
    modeNote.append(' ');
    const a = document.createElement('a');
    a.href = SETUP_GUIDE;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Read how to run the photo server.';
    modeNote.append(a);
  }
}

try {
  localStorage.removeItem(OLD_REMEMBER_KEY);
} catch {
  // Storage may be blocked.
}

renderMode({ mode: 'checking' });
export const serverStatus = readServerStatus().then(info => {
  renderMode(info);
  publishServerInfo(info);
  return info;
});

// --- Key field -------------------------------------------------------------

keyToggle.addEventListener('click', () => {
  const show = keyInput.type === 'password';
  keyInput.type = show ? 'text' : 'password';
  keyToggle.textContent = show ? 'Hide' : 'Show';
  keyToggle.setAttribute('aria-pressed', String(show));
});

// --- Connect ---------------------------------------------------------------

function showResult(kind, title, message, { setup = false } = {}) {
  result.replaceChildren();
  result.className = `immich-result${kind === 'error' ? ' is-error' : kind === 'busy' ? ' is-busy' : ''}`;
  if (title) {
    const strong = document.createElement('strong');
    strong.textContent = title;
    result.append(strong);
  }
  const p = document.createElement('span');
  p.textContent = message;
  result.append(p);
  if (setup) {
    result.append(' ');
    const a = document.createElement('a');
    a.href = SETUP_GUIDE;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Read how to set up the photo server.';
    result.append(a);
  }
}

function renderConnected(info) {
  $('immich-fact-server').textContent = info.server;
  $('immich-fact-version').textContent = `${info.version}${info.versionStatus === 'tested' ? ' (tested)' : ' (not yet tested with this app)'}`;
  $('immich-fact-account').textContent = info.account.name ? `${info.account.name} (${info.account.email})` : info.account.email;

  $('immich-fact-mode').textContent = info.mode === 'replace' ? 'Replace originals' : 'Read only';

  const warnings = $('immich-warnings');
  warnings.replaceChildren(...info.warnings.map(w => {
    const li = document.createElement('li');
    li.textContent = w;
    return li;
  }));

  const rows = [
    ...info.capabilities.required.map(c => ({ ...c, required: true })),
    ...info.capabilities.optional.map(c => ({ ...c, required: false })),
  ];
  $('immich-permission-rows').replaceChildren(...rows.map(c => {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    const code = document.createElement('code');
    code.textContent = c.name;
    name.append(code);
    const use = document.createElement('td');
    use.textContent = c.use;
    const status = document.createElement('td');
    status.className = c.granted ? 'perm-granted' : 'perm-missing';
    status.textContent = c.granted ? 'Granted' : (c.required ? 'Missing' : 'Not granted (optional)');
    tr.append(name, use, status);
    return tr;
  }));
}

function showForm(connected) {
  form.hidden = connected;
  connectedPanel.hidden = !connected;
}

form.addEventListener('submit', async e => {
  e.preventDefault();
  if (serverInfo.mode !== 'server') return;
  connectBtn.disabled = true;
  showResult('busy', null, 'Testing the connection…');
  try {
    const r = await immich.connect(keyInput.value, { immichUrl: serverInfo.immichUrl, mode: form.elements['immich-mode'].value });
    if (!r.ok) {
      showResult('error', r.title, r.message, { setup: r.setup });
      return;
    }
    // The key now lives only in the client. Clear the field so the page
    // holds no second copy.
    keyInput.value = '';
    keyInput.type = 'password';
    keyToggle.textContent = 'Show';
    keyToggle.setAttribute('aria-pressed', 'false');
    result.replaceChildren();
    renderConnected(r);
    showForm(true);
    $('immich-open-library-btn').focus();
  } catch (err) {
    showResult('error', 'Connection failed', err.message || String(err));
  } finally {
    connectBtn.disabled = serverInfo.mode !== 'server';
  }
});

$('immich-open-library-btn').addEventListener('click', () => {
  libraryFrom = 'wizard';
  switchView('gallery');
  openGallery();
});

// From the compressor back to the library, to add more photos, and return.
let libraryFrom = 'wizard';
const libraryBtns = [$('wizard-library-btn'), $('summary-library-btn')];
for (const button of libraryBtns) {
  button.addEventListener('click', () => {
    libraryFrom = state.currentView;
    openLibrary();
  });
}
export function openLibrary() {
  switchView('gallery');
  openGallery();
  $('gallery-title').focus();
}
// From the compressor to the start page, to switch between photos and videos.
// The photos stay open. The "Local files" tab lists them with its own button.
function renderReturn() {
  const open = state.files.length;
  $('start-return').hidden = !open || !$('source-local').hidden;
  $('start-return-text').textContent = `${open.toLocaleString()} photo${open === 1 ? ' is' : 's are'} still open in the compressor.`;
}
$('wizard-start-btn').addEventListener('click', () => {
  renderQueue();
  switchView('upload');
  document.querySelector('.source-tabs [aria-selected="true"]').focus();
});
$('start-return-btn').addEventListener('click', () => {
  state.currentIndex = Math.min(state.currentIndex, state.files.length - 1);
  switchView('wizard');
});
// After finish-ui.js has taken out the photos that are done.
document.addEventListener('viewchange', () => queueMicrotask(renderReturn));

export function openConnection() {
  switchView('upload');
  selectSource('immich');
}
$('gallery-return-btn').addEventListener('click', () => {
  state.currentIndex = Math.min(state.currentIndex, state.files.length - 1);
  switchView(libraryFrom);
});

function disconnect() {
  immich.disconnect();
}
$('immich-disconnect-btn').addEventListener('click', disconnect);
$('gallery-disconnect-btn').addEventListener('click', disconnect);
$('gallery-back-btn').addEventListener('click', openConnection);

immich.onChange(s => {
  for (const button of libraryBtns) button.hidden = !s.connected;
  if (s.connected) return;
  closeGallery();
  showForm(false);
  showResult('info', 'Disconnected', 'The API key and the library data were cleared from this page.');
  if (state.currentView === 'gallery') {
    switchView('upload');
    selectSource('immich');
  }
});
