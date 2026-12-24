// ---------------------------------
// PNG CONVERSION: PICKER, CONFIRMATION AND BATCH (PL02b)
// ---------------------------------
// Same-format output stays the default. A PNG is converted only after the
// user picks "Convert to JPEG" or "Convert to WebP" for it, or converts the
// pending PNGs from the batch panel, and confirms a list of what the new
// format keeps and loses. A transparent PNG converts to JPEG only onto a
// background colour the user picks.
//
// Readable text in the PNG always goes into the new file's XMP. With ExifTool on
// the photo server, the user may also add it to the description, which Immich
// can search. It is then one of the photo's metadata changes.
//
// Changing the format discards the current candidate, any approval of it and
// the optimizer's result, because they describe other bytes.

import { state } from './state.js';
import { escapeHtml } from './format.js';
import { runWorkerTask } from './worker-client.js';
import { outputType, formatLabel } from './output-format.js';
import { immich } from './immich/client.js';
import { readMark } from './immich/origin-mark.js';
import { convertedName } from './png/convert.js';
import { resetCandidate, renderWizardItem } from './wizard.js';
import { qualityCap } from './jpeg/encoder.js';
import { allowAbove85, cancelOptimizationFor } from './optimizer-ui.js';
import { renderFilmstrip, onFilmstripRender } from './filmstrip.js';
import { webpEncodable } from './webp/encodable.js';
import { describe } from './png/text.js';
import { currentDescriptions, metadataEditingAvailable, setPlan } from './metadata/wizard-panel.js';

const $ = id => document.getElementById(id);
const els = {
  group: $('format-group'),
  select: $('output-format'),
  note: $('format-note'),
  webpNote: $('webp-note'),
  webpOption: document.querySelector('#output-format option[value="image/webp"]'),
  batch: $('batch-convert-btn'),
  dialog: $('convert-dialog'),
  title: $('convert-dialog-title'),
  target: $('convert-target'),
  targetWebp: document.querySelector('#convert-target option[value="image/webp"]'),
  intro: $('convert-intro'),
  backgroundRow: $('convert-background-row'),
  background: $('convert-background'),
  textRow: $('convert-text-row'),
  text: $('convert-text'),
  textNote: $('convert-text-note'),
  list: $('convert-list'),
  cancel: $('convert-cancel-btn'),
  confirm: $('convert-confirm-btn'),
};

for (const option of [els.webpOption, els.targetWebp]) option.hidden = option.disabled = !webpEncodable();

function currentFile() {
  return state.files[state.currentIndex] || null;
}

// ---- the format of one image ----

// The photo's plan without the description an earlier conversion put in it.
function ownPlan(fileItem) {
  const { metadataPlan: plan, textDescription: added } = fileItem;
  if (!added || plan?.description?.value !== added.value) return plan || null;
  const { description, ...rest } = plan;
  const own = added.before ? { ...rest, description: added.before } : rest;
  return Object.keys(own).length ? own : null;
}

// description: the text for the description field, or null to leave it alone.
export function setConversion(fileItem, convert, description = null) {
  const own = ownPlan(fileItem);
  const plan = description === null ? own : { ...own, description: { choice: 'manual', value: description } };
  const samePlan = JSON.stringify(plan) === JSON.stringify(fileItem.metadataPlan || null);
  const before = JSON.stringify(fileItem.convert || null);
  if (samePlan && before === JSON.stringify(convert || null)) return;
  cancelOptimizationFor(fileItem);
  fileItem.optimizer = null;
  fileItem.convert = convert || null;
  // Each format has its own quality limit.
  if (!allowAbove85()) fileItem.quality = Math.min(fileItem.quality, qualityCap(fileItem));
  fileItem.textDescription = description === null ? null : { value: description, before: own?.description ?? null };
  if (samePlan) resetCandidate(fileItem);
  else setPlan(fileItem, plan);
}

// What compressing a WebP again means for its quality.
function renderWebpNote(fileItem) {
  const { webpInfo } = fileItem ?? {};
  els.webpNote.hidden = !webpInfo;
  if (!webpInfo) return;
  els.webpNote.textContent = webpInfo.animated ? 'This WebP is animated. The browser would keep only its first frame, so it cannot be compressed.'
    : webpInfo.lossless ? 'This WebP is lossless. The compressed file is lossy.'
      : 'This WebP is lossy already. Compressing it again loses a little more quality.';
  if (webpInfo.animated) return;
  madeByThisApp(fileItem).then(made => {
    if (made && currentFile() === fileItem) els.webpNote.textContent = 'This app has compressed this photo before. Compressing it again loses quality and saves little.';
  });
}

// Immich keeps a note on every photo this app replaced (immich/origin-mark.js).
function madeByThisApp(fileItem) {
  if (fileItem.source?.kind !== 'immich' || !immich.state().connected) return Promise.resolve(false);
  fileItem.compressedBefore ??= immich.metadata(fileItem.source.assetId).then(items => readMark(items) !== null, () => false);
  return fileItem.compressedBefore;
}

// Called by the wizard for the image on screen.
export function renderFormatGroup(fileItem) {
  renderWebpNote(fileItem);
  const png = !!fileItem && fileItem.type === 'image/png';
  els.group.hidden = !png;
  if (!png) return;
  els.select.value = outputType(fileItem);
  const c = fileItem.convert;
  if (!c) {
    els.note.textContent = '';
    return;
  }
  const bg = c.background ? ` Transparent pixels are flattened onto ${c.background}.` : '';
  els.note.textContent = `Saved as ${convertedName(fileItem.name, c.target)} if you accept the converted file.${bg}`;
}

els.select.addEventListener('change', () => {
  const fileItem = currentFile();
  if (!fileItem) return;
  const target = els.select.value;
  if (target === 'image/png') {
    setConversion(fileItem, null);
    renderWizardItem();
    return;
  }
  openDialog([fileItem], target);
});

// ---- the confirmation dialog ----

let dialogState = null; // { files, loading }

function plansFor(fileItem) {
  if (!fileItem.conversionPlans) {
    fileItem.conversionPlans = runWorkerTask('conversion_plan', { file: fileItem.fileObj });
    fileItem.conversionPlans.catch(() => { fileItem.conversionPlans = null; });
  }
  return fileItem.conversionPlans;
}

// The description with the PNG's text added: { text } (null when there is
// nothing to add) or { error }.
async function describeFile(fileItem, texts) {
  if (!texts.length || !metadataEditingAvailable()) return { text: null };
  try {
    const planned = ownPlan(fileItem)?.description;
    return { text: describe(planned ? [planned.value] : await currentDescriptions(fileItem), texts) };
  } catch (err) {
    return { text: null, error: err.message };
  }
}

async function openDialog(files, target) {
  const run = { files, plans: new Map(), loading: true };
  dialogState = run;
  els.target.value = target;
  els.title.textContent = files.length === 1 ? 'Convert PNG' : `Convert ${files.length} pending PNGs`;
  renderDialog();
  if (!els.dialog.open) els.dialog.showModal();
  // Few at a time: the photo server reads two files at once and queues some.
  const rest = [...files];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (rest.length && dialogState === run) {
      const f = rest.shift();
      try {
        const plans = await plansFor(f);
        run.plans.set(f, { ...plans, description: await describeFile(f, plans.texts) });
      } catch (err) {
        run.plans.set(f, { error: err.message });
      }
    }
  }));
  if (dialogState !== run) return;
  run.loading = false;
  renderDialog();
}

function planOf(f) {
  const p = dialogState.plans.get(f);
  if (!p) return null;
  if (p.error) return { refused: `The PNG could not be read: ${p.error}`, keeps: [], loses: [], needsBackground: false };
  return { ...p[els.target.value], hasText: p.texts.length > 0, description: p.description };
}

function renderDialog() {
  const { files, loading } = dialogState;
  const target = els.target.value;
  const label = formatLabel(target);
  els.intro.textContent = loading
    ? `Reading ${files.length === 1 ? 'the PNG' : `${files.length} PNGs`}…`
    : `The ${label} goes through the same quality search and score checks as any ${label}. ` +
      'The PNG stays the original: you still choose which file to keep.';
  const plans = files.map(planOf);
  els.backgroundRow.hidden = !plans.some(p => p && p.needsBackground);
  els.textRow.hidden = !plans.some(p => p && !p.refused && p.description?.text);
  els.textNote.hidden = metadataEditingAvailable() || !plans.some(p => p && !p.refused && p.hasText);
  els.confirm.disabled = loading || !plans.some(p => p && !p.refused);
  els.list.innerHTML = files.map((f, i) => {
    const p = plans[i];
    const name = `<div class="convert-file">${escapeHtml(f.name)} to ${escapeHtml(convertedName(f.name, target))}</div>`;
    if (!p) return `<li>${name}</li>`;
    if (p.refused) return `<li data-refused="true">${name}<p class="convert-refused">Not converted: ${escapeHtml(p.refused)}.</p></li>`;
    const keeps = p.keeps.length ? `Keeps: ${p.keeps.map(escapeHtml).join(', ')}.` : 'No metadata to keep.';
    const loses = p.loses.length
      ? `<p>Loses:</p><ul>${p.loses.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`
      : '<p>Loses nothing.</p>';
    const d = p.description;
    const added = d?.error ? `<p class="convert-refused">The text is not added to the description: ${escapeHtml(d.error)}</p>`
      : d?.text && els.text.checked ? `<p>Description:</p><p class="convert-description">${escapeHtml(d.text)}</p>` : '';
    return `<li>${name}<p>${keeps}</p>${loses}${added}</li>`;
  }).join('');
}

els.target.addEventListener('change', () => { if (dialogState) renderDialog(); });

els.text.addEventListener('change', () => { if (dialogState) renderDialog(); });

els.cancel.addEventListener('click', () => els.dialog.close());

// Closing by Cancel or Escape leaves every format as it was.
els.dialog.addEventListener('close', () => {
  dialogState = null;
  renderFormatGroup(currentFile());
});

els.confirm.addEventListener('click', () => {
  if (!dialogState || dialogState.loading) return;
  const target = els.target.value;
  const shown = currentFile();
  let shownChanged = false;
  for (const f of dialogState.files) {
    const p = planOf(f);
    if (!p || p.refused) continue;
    setConversion(f, { target, background: p.needsBackground ? els.background.value : null }, els.text.checked ? p.description?.text ?? null : null);
    if (f === shown) shownChanged = true;
  }
  els.dialog.close();
  renderFilmstrip();
  if (shownChanged) renderWizardItem();
});

// ---- batch ----

function pendingPngs() {
  return state.files.filter(f => f.type === 'image/png' && f.decision === 'pending' &&
    !(f.optimizer && f.optimizer.status === 'optimizing') && !f.batchQueued);
}

els.batch.addEventListener('click', () => {
  const files = pendingPngs();
  if (files.length) openDialog(files, 'image/jpeg');
});

onFilmstripRender(() => {
  els.batch.hidden = pendingPngs().length === 0;
});
