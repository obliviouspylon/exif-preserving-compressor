// Signing in to Immich, and the dialog that chooses videos from the library.
// The key goes to the video server once and is not kept in the page.
import { get, post } from './api.js';
import { count, duration, element, size } from './format.js';

const $ = id => document.getElementById(id);
const picked = new Map(); // id -> video
let shown = [];
let next = null;
let asked = 0;
let reading = null;
let onState = () => {};
let onAdded = () => {};

function show(id, text) {
  $(id).textContent = text ?? '';
  $(id).hidden = !text;
}

const CODEC_NAMES = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1' };

// Whether this sign-in may replace videos, and whether that runs now.
export let signedIn = false;
export let canReplace = false;
export let replacing = false;

// The state the server sends with every answer.
export function render({ configured, url, message, account, replacing: runs }) {
  signedIn = !!account;
  canReplace = !!account?.canReplace;
  replacing = !!runs;
  $('immich-choose').hidden = !account;
  $('returned-open').hidden = !canReplace;
  $('sign-in-open').hidden = !!account;
  $('account').hidden = !account;
  $('account-name').textContent = account ? `${account.name} on Immich ${account.version}` : '';
  $('sign-in-server').textContent = configured ? `Immich server: ${url}` : `${message} Set it to the address of your Immich server, then start the video tool again.`;
  $('sign-in-key').disabled = $('sign-in').disabled = !configured;
  show('immich-warnings', account?.warnings.join(' '));
  // Signed out, also from another tab or after 30 minutes.
  if (!account && $('library').open) $('library').close();
  for (const id of ['replace-dialog', 'returned']) if (!canReplace && $(id).open) $(id).close();
  if (account && $('sign-in-dialog').open) $('sign-in-dialog').close();
}

function showSelection() {
  const list = [...picked.values()];
  $('library-add').disabled = !list.length;
  $('library-add').textContent = list.length ? `Add ${count(list.length, 'video')} (${size(list.reduce((n, v) => n + v.size, 0))})` : 'Add';
  const free = shown.filter(v => !v.reason && !v.inList);
  const on = free.filter(v => picked.has(v.id)).length;
  $('library-all').disabled = !free.length;
  $('library-all').checked = on > 0 && on === free.length;
  $('library-all').indeterminate = on > 0 && on < free.length;
}

function row(video) {
  const reason = video.inList ? 'In the list' : video.reason;
  const box = element('input', { type: 'checkbox', checked: picked.has(video.id), disabled: !!reason });
  box.addEventListener('change', () => {
    if (box.checked) picked.set(video.id, video);
    else picked.delete(video.id);
    showSelection();
  });
  const facts = [
    video.taken?.slice(0, 10),
    video.seconds === null ? null : duration(video.seconds),
    video.width && video.height ? `${video.width}x${video.height}` : null,
    video.size && video.seconds ? `${(video.size * 8 / 1e6 / video.seconds).toFixed(1)} Mbit/s` : null,
    CODEC_NAMES[video.codec],
  ].filter(Boolean).join(', ');
  const picture = element('img', { src: `/api/thumbnail/${video.id}`, alt: '', loading: 'lazy', width: 72, height: 48 });
  picture.addEventListener('error', () => { picture.style.visibility = 'hidden'; });
  return element('li', {}, element(
    'label', {}, box, picture,
    element('span', { className: 'library-name' }, video.name, element('span', { className: 'muted', textContent: reason ? `${facts}. ${reason}.` : facts })),
    element('span', { textContent: video.size === null ? '' : size(video.size) }),
  ));
}

async function load(more = false) {
  const mine = ++asked;
  if (!more) { shown = []; next = null; $('library-files').replaceChildren(); }
  $('library-more').disabled = true;
  $('library-status').textContent = $('library-codec').value ? 'Reading the start of each video. This can take a while.' : 'Reading the library.';
  reading?.abort();
  reading = new AbortController();
  const query = new URLSearchParams({ sort: $('library-sort').value, minMB: $('library-min').value, minSeconds: $('library-seconds').value, minMbps: $('library-rate').value, codec: $('library-codec').value, takenFrom: $('library-from').value, takenTo: $('library-to').value });
  if (more) query.set('cursor', next);
  try {
    const page = await get(`immich-videos?${query}`, reading.signal);
    if (mine !== asked) return;
    // The library can change between two pages.
    const known = new Set(shown.map(v => v.id));
    const videos = page.videos.filter(v => !known.has(v.id));
    shown.push(...videos);
    next = page.next;
    show('library-problem', null);
    $('library-files').append(...videos.map(row));
    $('library-status').textContent = shown.length ? `${count(shown.length, 'video')} shown${next ? ', and there are more' : ''}.` : next ? 'No match so far. "Show more" looks further.' : 'No videos match.';
  } catch (e) {
    if (mine !== asked) return;
    $('library-status').textContent = '';
    show('library-problem', e.message);
  }
  $('library-more').hidden = !next;
  $('library-more').disabled = false;
  showSelection();
}

function openLibrary() {
  picked.clear();
  $('library').showModal();
  load();
}

// The photo page's "Replace videos" opens this page with #immich.
export function openFromLink(signedIn) {
  if (location.hash !== '#immich') return;
  history.replaceState(null, '', location.pathname);
  $(signedIn ? 'immich-choose' : 'sign-in-open').click();
}

export function setUp({ state, added }) {
  onState = state;
  onAdded = added;
  $('sign-in-open').addEventListener('click', () => { show('sign-in-problem', null); $('sign-in-key').value = ''; $('sign-in-dialog').showModal(); });
  $('sign-in-dialog').addEventListener('close', () => { $('sign-in-key').value = ''; });
  $('sign-in-form').addEventListener('submit', async e => {
    e.preventDefault();
    const key = $('sign-in-key').value;
    $('sign-in-key').value = '';
    $('sign-in').disabled = true;
    show('sign-in-problem', null);
    try {
      const result = await post('sign-in', { key });
      $('sign-in').disabled = false;
      onState(result.state);
      // Straight to the library, unless earlier videos wait for a decision.
      if (!result.state.jobs?.some(j => j.fromImmich)) openLibrary();
    } catch (err) {
      $('sign-in').disabled = false;
      show('sign-in-problem', err.message);
      $('sign-in-key').focus();
    }
  });
  $('sign-out').addEventListener('click', async () => {
    picked.clear();
    try { onState((await post('sign-out', {})).state); } catch (e) { onAdded({ problem: e.message }); }
  });
  $('immich-choose').addEventListener('click', openLibrary);
  $('library-filters').addEventListener('submit', e => e.preventDefault());
  // Reading the codecs of a closed dialog helps nobody.
  $('library').addEventListener('close', () => { asked++; reading?.abort(); });
  // A new filter keeps the chosen videos. The button counts them all.
  for (const id of ['library-sort', 'library-min', 'library-seconds', 'library-rate', 'library-codec', 'library-from', 'library-to']) $(id).addEventListener('change', () => load());
  $('library-more').addEventListener('click', () => load(true));
  $('library-all').addEventListener('change', () => {
    for (const v of shown) if (!v.reason && !v.inList) { if ($('library-all').checked) picked.set(v.id, v); else picked.delete(v.id); }
    $('library-files').replaceChildren(...shown.map(row));
    showSelection();
  });
  $('library-add').addEventListener('click', async () => {
    $('library-add').disabled = true;
    try {
      // The server takes 500 at a time.
      const ids = [...picked.keys()];
      const skipped = [];
      let result;
      for (let i = 0; i < ids.length; i += 500) {
        result = await post('add-immich', { ids: ids.slice(i, i + 500) });
        skipped.push(...result.skipped);
      }
      picked.clear();
      $('library').close();
      onAdded({ ...result, skipped });
    } catch (e) {
      show('library-problem', e.message);
      showSelection();
    }
  });
}

// Asks before videos are replaced. start() runs when the user confirms.
export async function confirmReplace(jobs, start) {
  const before = jobs.reduce((n, j) => n + j.result.bytes, 0);
  const after = jobs.reduce((n, j) => n + j.result.newBytes, 0);
  $('replace-what').textContent = `${count(jobs.length, 'video')}, ${size(before)} now and ${size(after)} afterwards. ${jobs.length > 1 ? 'They are replaced one after the other.' : jobs[0].name}`;
  $('replace-start').textContent = `Replace ${count(jobs.length, 'video')}`;
  $('replace-start').disabled = true;
  $('replace-start').onclick = () => { $('replace-dialog').close(); start(); };
  show('replace-problem', null);
  $('replace-dialog').showModal();
  try {
    const { problem, days } = await get('replace-check');
    show('replace-problem', problem);
    if (days) $('replace-trash').textContent = `The original goes to the Immich trash. Immich deletes it from there after ${count(days, 'day')}.`;
    $('replace-start').disabled = !!problem;
  } catch (e) {
    show('replace-problem', e.message);
  }
}
