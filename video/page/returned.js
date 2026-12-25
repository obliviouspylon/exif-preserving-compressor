// The "Returned originals" dialog. The server searches and moves
// (video/returned.mjs). This page asks for the state while it works.
import { get, post } from './api.js';
import { count, element, size } from './format.js';

const $ = id => document.getElementById(id);
const left = new Set(); // originals the user unticked
let state = { busy: false, pairs: [] };
let timer;

const chosen = () => state.pairs.filter(p => !p.reasons.length && !left.has(p.id));

function problem(text) {
  $('returned-problem').textContent = text ?? '';
  $('returned-problem').hidden = !text;
}

function renderButtons() {
  const n = chosen().length;
  $('returned-find').disabled = state.busy;
  $('returned-stop').hidden = !state.busy;
  $('returned-move').hidden = !state.pairs.some(p => !p.reasons.length);
  $('returned-move').disabled = state.busy || !n;
  $('returned-move').textContent = `Move ${count(n, 'returned original')} to the trash`;
}

function row(pair) {
  const facts = `Original ${size(pair.bytes)}, compressed video ${pair.keptBytes === null ? 'of unknown size' : size(pair.keptBytes)}.`;
  const text = pair.reasons.length ? `${facts} Left out: ${pair.reasons.join(' ')}` : [facts, ...pair.notes].join(' ');
  const box = element('input', { type: 'checkbox', checked: !pair.reasons.length && !left.has(pair.id), disabled: state.busy || pair.reasons.length > 0 });
  box.addEventListener('change', () => {
    if (box.checked) left.delete(pair.id);
    else left.add(pair.id);
    renderButtons();
  });
  return element('li', {}, element('label', {}, box, element('span', { className: 'library-name' }, pair.name, element('span', { className: 'muted', textContent: text }))));
}

function apply(next) {
  const changed = next.busy !== state.busy || JSON.stringify(next.pairs) !== JSON.stringify(state.pairs);
  state = next;
  $('returned-status').textContent = (state.busy ? state.step ?? 'Starting.' : state.message) ?? '';
  if (changed || !$('returned-files').children.length) $('returned-files').replaceChildren(...state.pairs.map(row));
  renderButtons();
}

async function poll() {
  clearTimeout(timer);
  try {
    apply(await get('returned'));
    problem(null);
  } catch (e) {
    problem(e.message);
  }
  if (state.busy && $('returned').open) timer = setTimeout(poll, 700);
}

async function act(route, body = {}) {
  try {
    await post(route, body);
  } catch (e) {
    await poll();
    return problem(e.message);
  }
  await poll();
}

export function setUp() {
  $('returned-open').addEventListener('click', () => {
    state = { busy: false, pairs: [] };
    $('returned-files').replaceChildren();
    $('returned').showModal();
    poll();
  });
  $('returned-find').addEventListener('click', () => { left.clear(); act('find-returned'); });
  $('returned-stop').addEventListener('click', () => act('stop-returned'));
  $('returned-move').addEventListener('click', () => {
    const list = chosen();
    const total = size(list.reduce((n, p) => n + p.bytes, 0));
    if (confirm(`Move ${count(list.length, 'original')} (${total}) to the Immich trash? The compressed videos stay. You can restore the originals in Immich until it empties its trash.`)) act('move-returned', { ids: list.map(p => p.id) });
  });
}
