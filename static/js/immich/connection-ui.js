// Source picker and Immich connection form (A02). Server text is only ever
// set with textContent.
import { immich } from './client.js';
import { openGallery, closeGallery } from './gallery-ui.js';
import { switchView } from '../views.js';
import { state } from '../state.js';

const DEPLOYMENT_GUIDE = 'https://github.com/obliviouspylon/exif-preserving-compressor/blob/main/docs/phase3/deployment.md';
const REMEMBER_KEY = 'immich.serverUrl';

const $ = id => document.getElementById(id);
const tabs = [$('source-tab-local'), $('source-tab-immich')];
const form = $('immich-connect-form');
const serverInput = $('immich-server-url');
const keyInput = $('immich-api-key');
const keyToggle = $('immich-key-toggle');
const rememberBox = $('immich-remember');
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
}

tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => selectSource(i === 0 ? 'local' : 'immich'));
  tab.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? 1 : (i + 1) % 2;
    selectSource(next === 0 ? 'local' : 'immich');
    tabs[next].focus();
  });
});

// --- Server address --------------------------------------------------------

function readRemembered() {
  try {
    return localStorage.getItem(REMEMBER_KEY);
  } catch {
    return null;
  }
}

function writeRemembered(value) {
  try {
    if (value) localStorage.setItem(REMEMBER_KEY, value);
    else localStorage.removeItem(REMEMBER_KEY);
  } catch {
    // Storage may be blocked; remembering is optional.
  }
}

const remembered = readRemembered();
if (remembered) {
  serverInput.value = remembered;
  rememberBox.checked = true;
} else if (/^https?:$/.test(location.protocol) && !location.hostname.endsWith('.github.io')) {
  // Deployment mode B: Immich shares this page's origin.
  serverInput.value = location.origin;
}

// --- Key field -------------------------------------------------------------

keyToggle.addEventListener('click', () => {
  const show = keyInput.type === 'password';
  keyInput.type = show ? 'text' : 'password';
  keyToggle.textContent = show ? 'Hide' : 'Show';
  keyToggle.setAttribute('aria-pressed', String(show));
});

// --- Connect ---------------------------------------------------------------

function showResult(kind, title, message, { deployment = false } = {}) {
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
  if (deployment) {
    result.append(' ');
    const a = document.createElement('a');
    a.href = DEPLOYMENT_GUIDE;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Read about the deployment modes.';
    result.append(a);
  }
}

function renderConnected(info) {
  $('immich-fact-server').textContent = info.server;
  $('immich-fact-version').textContent = `${info.version}${info.versionStatus === 'tested' ? ' (tested)' : ' (not yet tested with this app)'}`;
  $('immich-fact-account').textContent = info.account.name ? `${info.account.name} (${info.account.email})` : info.account.email;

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
  connectBtn.disabled = true;
  showResult('busy', null, 'Testing the connection…');
  try {
    const r = await immich.connect(serverInput.value, keyInput.value);
    if (!r.ok) {
      showResult('error', r.title, r.message, { deployment: r.deployment });
      return;
    }
    // The key now lives only in the client. Clear the field so the page
    // holds no second copy.
    keyInput.value = '';
    keyInput.type = 'password';
    keyToggle.textContent = 'Show';
    keyToggle.setAttribute('aria-pressed', 'false');
    serverInput.value = r.server;
    writeRemembered(rememberBox.checked ? r.server : null);
    result.replaceChildren();
    renderConnected(r);
    showForm(true);
    $('immich-open-library-btn').focus();
  } catch (err) {
    showResult('error', 'Connection failed', err.message || String(err));
  } finally {
    connectBtn.disabled = false;
  }
});

rememberBox.addEventListener('change', () => {
  if (!rememberBox.checked) writeRemembered(null);
});

$('immich-open-library-btn').addEventListener('click', () => {
  switchView('gallery');
  openGallery();
});

function disconnect() {
  immich.disconnect();
}
$('immich-disconnect-btn').addEventListener('click', disconnect);
$('gallery-disconnect-btn').addEventListener('click', disconnect);
$('gallery-back-btn').addEventListener('click', () => {
  switchView('upload');
  selectSource('immich');
});

immich.onChange(s => {
  if (s.connected) return;
  closeGallery();
  showForm(false);
  showResult('info', 'Disconnected', 'The API key and the library data were cleared from this page.');
  if (state.currentView === 'gallery') {
    switchView('upload');
    selectSource('immich');
  }
});
