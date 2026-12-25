// The dialog that compares a copy with its original: both videos in step, or
// single frames. A slider shows the original on the left and the copy on the
// right. The other choices show one version alone, and Space switches.
import { mediaUrl } from './api.js';
import { element, saving, size } from './format.js';

const $ = id => document.getElementById(id);
const dialog = $('compare');
const stage = $('stage');
const VERSIONS = ['original', 'copy'];
const videos = { original: $('video-original'), copy: $('video-copy') };
const stills = { original: $('still-original'), copy: $('still-copy') };
let job = null;
// 'slider', 'original' or 'copy'.
let version = 'slider';
let split = 50;
let view = 'video';
let frame = 0;
// Whether this browser shows a picture for each version: null means unknown.
let playable = {};
let leader = null;

// The divider keeps its place in the window while a full size picture scrolls
// below it, so the clipping is measured from the picture's own left edge.
function placeDivider() {
  const x = (split / 100) * stage.clientWidth;
  $('divider').style.left = `${x}px`;
  $('divider').setAttribute('aria-valuenow', String(Math.round(split)));
  $('divider').setAttribute('aria-valuetext', `${Math.round(split)}% original`);
  const edge = stage.getBoundingClientRect().left + stage.clientLeft + x;
  for (const list of [videos, stills]) {
    const [original, copy] = VERSIONS.map(v => list[v]);
    const box = copy.getBoundingClientRect();
    const slide = version === 'slider' && box.width > 0;
    copy.style.clipPath = slide ? `inset(0 0 0 ${edge - box.left}px)` : '';
    original.style.clipPath = slide ? `inset(0 ${box.right - edge}px 0 0)` : '';
  }
}

function setSplit(value) {
  split = Math.min(100, Math.max(0, value));
  placeDivider();
}

function layout() {
  stage.classList.toggle('actual', $('actual').getAttribute('aria-pressed') === 'true');
  const actual = stage.classList.contains('actual');
  for (const v of VERSIONS) {
    for (const [node, kind, w, h] of [[videos[v], 'video', videos[v].videoWidth, videos[v].videoHeight], [stills[v], 'frames', stills[v].naturalWidth, stills[v].naturalHeight]]) {
      node.hidden = view !== kind;
      node.classList.toggle('other', version !== 'slider' && v !== version);
      // One pixel of the video on one pixel of the screen.
      node.style.width = actual && w ? `${w / devicePixelRatio}px` : '';
      node.style.height = actual && h ? `${h / devicePixelRatio}px` : '';
    }
    $(`show-${v}`).setAttribute('aria-pressed', String(v === version));
    $(`label-${v}`).hidden = version !== 'slider' && v !== version;
  }
  $('show-slider').setAttribute('aria-pressed', String(version === 'slider'));
  $('divider').hidden = version !== 'slider';
  $('view-video').setAttribute('aria-pressed', String(view === 'video'));
  $('view-frames').setAttribute('aria-pressed', String(view === 'frames'));
  $('video-controls').hidden = view !== 'video';
  $('frame-controls').hidden = view !== 'frames';
  const missing = VERSIONS.filter(v => playable[v] === false);
  const text = !missing.length ? ''
    : missing.length === 2 ? 'This browser cannot play either version, so compare single frames.'
      : `This browser cannot play the ${missing[0]} (${missing[0] === 'original' ? job.result.codec.toUpperCase() : 'AV1'}), so compare single frames. The ${VERSIONS.find(v => v !== missing[0])} plays under Video.`;
  if ($('compare-problem').textContent !== text) $('compare-problem').textContent = text;
  $('compare-problem').hidden = !text;
  placeDivider();
}

function show(next) {
  version = next;
  layout();
}

async function showFrame(n) {
  frame = Math.min(job.result.frames - 1, Math.max(0, n));
  const sample = job.result.samples.find(s => s.frame === frame);
  $('frame-label').textContent = `Frame ${frame + 1} of ${job.result.frames}${sample ? `, score ${sample.score.toFixed(1)}` : ''}`;
  $('samples').value = sample ? String(frame) : '';
  $('frame-back').disabled = frame === 0;
  $('frame-next').disabled = frame === job.result.frames - 1;
  stage.setAttribute('aria-busy', 'true');
  const [id, mine] = [job.id, frame];
  // Both images change together, so no switch compares two different frames.
  const loaded = await Promise.all(VERSIONS.map(async v => {
    const image = new Image();
    image.src = mediaUrl('still', id, v, mine);
    await image.decode();
    return image.src;
  })).catch(() => null);
  if (job?.id !== id || frame !== mine) return;
  stage.removeAttribute('aria-busy');
  if (!loaded) {
    $('compare-problem').textContent = 'This frame could not be read.';
    $('compare-problem').hidden = false;
    return;
  }
  VERSIONS.forEach((v, i) => { stills[v].src = loaded[i]; });
  await Promise.all(VERSIONS.map(v => stills[v].decode().catch(() => {})));
  layout();
}

function setView(next) {
  view = next;
  if (view === 'frames') {
    VERSIONS.forEach(v => videos[v].pause());
    showFrame(frame);
  } else play();
  layout();
}

// Keeps the second video in step with the first. Small differences are made
// up by speed, because a jump would show as a stutter.
let stepping = 0;
function keepStep() {
  stepping = 0;
  if (!job || view !== 'video' || !leader) return;
  if (!leader.paused && leader.duration) {
    $('seek').value = String(leader.currentTime / leader.duration);
    const other = VERSIONS.map(v => videos[v]).find(v => v !== leader);
    if (VERSIONS.every(v => playable[v]) && !other.seeking) {
      const behind = leader.currentTime - other.currentTime;
      // Around the start of a repeat, one of them is still at the end.
      const repeat = Math.abs(behind) > leader.duration / 2;
      if (Math.abs(behind) > 0.3 && !repeat) other.currentTime = leader.currentTime;
      other.playbackRate = Math.abs(behind) < 0.008 || repeat ? 1 : 1 + Math.min(0.5, Math.max(-0.5, behind * 3));
      if (other.paused) other.play().catch(() => {});
    }
  }
  stepping = requestAnimationFrame(keepStep);
}

function play() {
  VERSIONS.forEach(v => { if (playable[v] !== false) videos[v].play().catch(() => {}); });
  $('play').textContent = 'Pause';
  stepping ||= requestAnimationFrame(keepStep);
}

function pause() {
  VERSIONS.forEach(v => videos[v].pause());
  if (leader) for (const v of VERSIONS) videos[v].currentTime = leader.currentTime;
  $('play').textContent = 'Play';
}

function known(v, works) {
  if (playable[v] !== null) return;
  playable[v] = works;
  if (VERSIONS.some(x => playable[x] === null)) return;
  leader = VERSIONS.map(x => (playable[x] ? videos[x] : null)).find(Boolean) ?? null;
  $('play').disabled = $('seek').disabled = $('sound').disabled = !leader;
  if (view === 'video' && VERSIONS.every(x => playable[x])) {
    VERSIONS.forEach(x => { videos[x].currentTime = 0; });
    play();
  } else if (view === 'video') setView('frames');
  layout();
}

const waiting = jobs => jobs.filter(j => j.status === 'ready');

export function open(next, jobs) {
  job = next;
  const r = job.result;
  playable = { original: null, copy: null };
  leader = null;
  version = 'slider';
  split = 50;
  view = 'video';
  frame = r.samples.reduce((a, b) => (b.score < a.score ? b : a)).frame;
  $('compare-title').textContent = job.name;
  $('compare-facts').textContent = `${size(r.bytes)} to ${size(r.newBytes)}, ${saving(r.bytes, r.newBytes)}. Lowest score ${r.score.toFixed(1)}. Sound and metadata are unchanged.`;
  $('samples').replaceChildren(element('option', { value: '', textContent: 'Choose', disabled: true }), ...[...r.samples].sort((a, b) => a.score - b.score).map((s, i) => element('option', { value: String(s.frame), textContent: `Frame ${s.frame + 1}, score ${s.score.toFixed(1)}${i ? '' : ' (lowest)'}` })));
  $('sound').setAttribute('aria-pressed', 'false');
  for (const v of VERSIONS) {
    stills[v].removeAttribute('src');
    videos[v].muted = true;
    videos[v].src = mediaUrl('video', job.id, v);
  }
  refresh(jobs);
  layout();
  if (!dialog.open) {
    dialog.showModal();
    stage.focus();
  }
}

// Called after each change of the list.
export function refresh(jobs) {
  if (!job) return;
  const now = jobs.find(j => j.id === job.id);
  $('approve').disabled = $('reject').disabled = now?.status !== 'ready';
  const others = waiting(jobs).filter(j => j.id !== job.id);
  $('previous-job').disabled = $('next-job').disabled = !others.length;
}

// The video to show after this one, or null.
export function neighbour(jobs, step) {
  const list = jobs.filter(j => j.status === 'ready' || j.id === job?.id);
  const at = list.findIndex(j => j.id === job?.id);
  const next = at < 0 ? list[0] : list[(at + step + list.length) % list.length];
  return next && next.id !== job?.id ? next : null;
}

export const currentId = () => job?.id ?? null;
export const close = () => dialog.close();

export function setUp() {
  dialog.addEventListener('close', () => {
    job = null;
    // Lets the server close the files.
    VERSIONS.forEach(v => { videos[v].removeAttribute('src'); videos[v].load(); stills[v].removeAttribute('src'); });
  });
  for (const v of VERSIONS) {
    // Without the codec a browser reports a size of 0 or an error.
    videos[v].addEventListener('loadeddata', () => { if (job) known(v, videos[v].videoWidth > 0); });
    videos[v].addEventListener('error', () => { if (job && videos[v].hasAttribute('src')) known(v, false); });
    $(`show-${v}`).addEventListener('click', () => show(v));
  }
  $('show-slider').addEventListener('click', () => show('slider'));
  const divider = $('divider');
  const drag = e => { if (divider.hasPointerCapture(e.pointerId)) setSplit(100 * (e.clientX - stage.getBoundingClientRect().left) / stage.clientWidth); };
  divider.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
    divider.focus();
  });
  divider.addEventListener('pointermove', drag);
  divider.addEventListener('dblclick', () => setSplit(50));
  divider.addEventListener('keydown', e => {
    const step = e.shiftKey ? 10 : 2;
    const next = { ArrowLeft: split - step, ArrowRight: split + step, Home: 0, End: 100 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setSplit(next);
  });
  stage.addEventListener('scroll', placeDivider);
  new ResizeObserver(placeDivider).observe(stage);
  $('seek').addEventListener('input', () => { if (leader?.duration) for (const v of VERSIONS) videos[v].currentTime = Number($('seek').value) * leader.duration; });
  $('play').addEventListener('click', () => (leader?.paused ? play() : pause()));
  $('sound').addEventListener('click', () => {
    if (!leader) return;
    leader.muted = !leader.muted;
    $('sound').setAttribute('aria-pressed', String(!leader.muted));
  });
  $('view-video').addEventListener('click', () => setView('video'));
  $('view-frames').addEventListener('click', () => setView('frames'));
  $('actual').addEventListener('click', () => { $('actual').setAttribute('aria-pressed', String($('actual').getAttribute('aria-pressed') !== 'true')); layout(); });
  $('frame-back').addEventListener('click', () => showFrame(frame - 1));
  $('frame-next').addEventListener('click', () => showFrame(frame + 1));
  $('samples').addEventListener('change', () => showFrame(Number($('samples').value)));
  dialog.addEventListener('keydown', e => {
    if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    // Space also presses buttons, so it keeps its meaning there.
    if (e.target.closest('button, select, input')) return;
    e.preventDefault();
    show(version === 'original' ? 'copy' : 'original');
  });
}
