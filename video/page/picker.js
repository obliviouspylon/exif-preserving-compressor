// The dialog that chooses videos from the folders of this computer. A browser
// does not tell a page where a chosen file lies, so the server lists them.
import { get, post } from './api.js';
import { count, element, size } from './format.js';

const $ = id => document.getElementById(id);
const dialog = $('picker');
let folder = null;
const picked = new Set();
let onAdded = () => {};

const ORDER = {
  size: (a, b) => b.size - a.size,
  date: (a, b) => b.date - a.date,
  name: (a, b) => a.name.localeCompare(b.name),
};
const free = () => folder?.videos.filter(v => !v.hasCopy) ?? [];

function problem(text) {
  $('picker-problem').textContent = text ?? '';
  $('picker-problem').hidden = !text;
}

function showSelection() {
  const list = free().filter(v => picked.has(v.path));
  $('add').disabled = !list.length;
  $('add').textContent = list.length ? `Add ${count(list.length, 'video')} (${size(list.reduce((n, v) => n + v.size, 0))})` : 'Add';
  $('pick-all').checked = list.length > 0 && list.length === free().length;
  $('pick-all').indeterminate = list.length > 0 && list.length < free().length;
  $('pick-all').disabled = !free().length;
}

function showFiles() {
  const videos = [...(folder?.videos ?? [])].sort(ORDER[$('sort').value]);
  $('files').replaceChildren(...videos.map(v => {
    const box = element('input', { type: 'checkbox', checked: picked.has(v.path), disabled: v.hasCopy });
    box.addEventListener('change', () => { picked[box.checked ? 'add' : 'delete'](v.path); showSelection(); });
    return element('li', {}, element('label', {}, box, element('span', { textContent: v.name }), element('span', { className: 'muted', textContent: v.hasCopy ? 'Has a copy' : size(v.size) })));
  }));
  if (!videos.length) $('files').append(element('li', { className: 'muted', textContent: 'No MP4 videos in this folder.' }));
  showSelection();
}

const folderButton = (name, path) => {
  const button = element('button', { type: 'button', textContent: name });
  button.addEventListener('click', () => open(path));
  return element('li', {}, button);
};

let asked = 0;
let typing = false;
// `first` marks the folder the dialog opens by itself. It gives way to a path
// the user is typing meanwhile.
async function open(path, first = false) {
  const mine = ++asked;
  try {
    const next = await get(`folder?path=${encodeURIComponent(path)}`);
    if (mine !== asked || (first && typing)) return;
    folder = next;
    picked.clear();
    problem(null);
    // Text put into a field the user has just clicked would mix with theirs.
    if (!first || document.activeElement !== $('path')) $('path').value = folder.path;
    typing = false;
    $('up').disabled = !folder.parent;
    const join = name => `${folder.path.replace(/[\\/]$/, '')}${folder.path.includes('\\') ? '\\' : '/'}${name}`;
    $('folders').replaceChildren(...folder.folders.map(name => folderButton(name, join(name))));
    showFiles();
    try { localStorage.setItem('video-folder', folder.path); } catch { /* private window */ }
  } catch (e) {
    if (mine === asked && !(first && typing)) problem(e.message);
  }
}

export async function choose() {
  dialog.showModal();
  problem(null);
  const before = asked;
  typing = false;
  try {
    const places = await get('places');
    $('places').replaceChildren(...places.map(p => folderButton(p.name, p.path)));
    let last = null;
    try { last = localStorage.getItem('video-folder'); } catch { /* private window */ }
    // The user can be faster and have opened a folder already.
    if (asked !== before) return;
    await open(folder?.path ?? last ?? places[0]?.path ?? '/', true);
    // The last folder can be gone. The first place always exists.
    if (!folder && !typing && places.length) await open(places[0].path, true);
  } catch (e) {
    problem(e.message);
  }
}

export function setUp(added) {
  onAdded = added;
  $('path-form').addEventListener('submit', e => { e.preventDefault(); open($('path').value); });
  $('path').addEventListener('input', () => { typing = true; });
  $('up').addEventListener('click', () => open(folder.parent));
  $('sort').addEventListener('change', showFiles);
  $('pick-all').addEventListener('change', () => {
    const all = $('pick-all').checked;
    picked.clear();
    if (all) free().forEach(v => picked.add(v.path));
    showFiles();
  });
  $('add').addEventListener('click', async () => {
    const files = [...folder.videos].sort(ORDER[$('sort').value]).filter(v => picked.has(v.path)).map(v => v.path);
    $('add').disabled = true;
    try {
      const result = await post('add', { files });
      picked.clear();
      dialog.close();
      onAdded(result);
    } catch (e) {
      problem(e.message);
      showSelection();
    }
  });
}
