// The per-field choices under the metadata comparison (M03): keep the file's
// value, use Immich's, enter one, or remove it. Applying them sets the
// photo's metadata plan; the compressor then writes it into the compressed
// photo and checks the result.
import { CHOICE_TEXT, EDITABLE, parseManual } from './plan.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// The value as the manual input shows it.
function inputText(id, value) {
  if (value === null || value === undefined) return '';
  if (id === 'gps') return `${value[0]}, ${value[1]}`;
  if (id === 'keywords') return value.join(', ');
  if (id === 'date') return value.slice(0, 19);
  return String(value);
}

const RATINGS = [['5', '5 of 5'], ['4', '4 of 5'], ['3', '3 of 5'], ['2', '2 of 5'], ['1', '1 of 5'], ['0', 'Unrated'], ['-1', 'Rejected']];

function manualInput(id, inputId) {
  let input;
  if (id === 'rating') {
    input = el('select');
    for (const [v, t] of RATINGS) {
      const o = el('option', null, t);
      o.value = v;
      input.append(o);
    }
  } else if (id === 'description') {
    input = el('textarea');
    input.rows = 2;
    input.maxLength = 2000;
  } else {
    input = el('input');
    input.type = id === 'date' ? 'datetime-local' : 'text';
    if (id === 'date') input.step = '1';
    input.placeholder = { offset: '+01:00', gps: '43.6426, -79.3871', keywords: 'harbour, Lisbon' }[id] || '';
    input.autocomplete = 'off';
    input.spellcheck = id === 'keywords';
  }
  input.id = inputId;
  input.className = 'metadata-manual';
  return input;
}

// rows: compareMetadata's rows. plan: the photo's current plan or null.
// onApply(plan or null) is called with a validated plan, or null to discard.
export function renderChoices(rows, plan, { hasImmich, onApply }) {
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  const form = el('form', 'metadata-choices');
  form.noValidate = true;
  const fieldset = el('fieldset');
  fieldset.append(el('legend', null, 'Change fields in the compressed photo'));
  fieldset.append(el('p', 'field-note', 'Changes are written into the compressed photo with ExifTool, then read back and checked. If you keep the original instead, it stays as it is.'));

  const controls = [];
  for (const { id, label } of EDITABLE) {
    const row = byId[id];
    const planned = plan?.[id];
    const immichValue = hasImmich && row?.immich && !row.immich.unknown ? row.immich.value : null;
    const fileValue = row?.file?.value ?? null;

    const wrap = el('div', 'metadata-choice');
    wrap.dataset.field = id;
    const selectId = `metadata-choice-${id}`;
    const lab = el('label', 'metadata-choice-label', label);
    lab.htmlFor = selectId;
    const select = el('select');
    select.id = selectId;
    const options = [['keep', fileValue === null ? 'Leave it empty' : CHOICE_TEXT.keep]];
    if (immichValue !== null) options.push(['immich', `${CHOICE_TEXT.immich}: ${row.immich.display}`]);
    options.push(['manual', CHOICE_TEXT.manual]);
    if (fileValue !== null || planned?.choice === 'clear') options.push(['clear', id === 'gps' ? 'Remove it, with the altitude' : CHOICE_TEXT.clear]);
    for (const [v, t] of options) {
      const o = el('option', null, t);
      o.value = v;
      select.append(o);
    }
    select.value = planned && options.some(([v]) => v === planned.choice) ? planned.choice : 'keep';

    const inputId = `metadata-manual-${id}`;
    const manualLabel = el('label', 'visually-hidden', `${label}, new value`);
    manualLabel.htmlFor = inputId;
    const input = manualInput(id, inputId);
    input.value = inputText(id, planned?.choice === 'manual' ? planned.value : fileValue ?? (id === 'rating' ? 0 : null));
    if (id === 'rating' && !input.value) input.value = '0';
    const error = el('p', 'metadata-choice-error');
    error.id = `metadata-error-${id}`;
    error.hidden = true;
    const manualBox = el('div', 'metadata-manual-box');
    manualBox.append(manualLabel, input, error);
    const sync = () => { manualBox.hidden = select.value !== 'manual'; };
    select.addEventListener('change', sync);
    sync();

    wrap.append(lab, select, manualBox);
    fieldset.append(wrap);
    controls.push({ id, label, select, input, error, immichValue });
  }

  const buttons = el('div', 'metadata-choice-buttons');
  const apply = el('button', 'immich-primary-btn', 'Apply changes');
  apply.type = 'submit';
  buttons.append(apply);
  if (plan) {
    const discard = el('button', 'immich-secondary-btn', 'Discard changes');
    discard.type = 'button';
    discard.addEventListener('click', () => onApply(null));
    buttons.append(discard);
  }
  fieldset.append(buttons);
  form.append(fieldset);

  form.addEventListener('submit', e => {
    e.preventDefault();
    const next = {};
    let firstBad = null;
    for (const c of controls) {
      c.error.hidden = true;
      c.input.removeAttribute('aria-invalid');
      c.input.removeAttribute('aria-describedby');
      const choice = c.select.value;
      if (choice === 'keep') continue;
      if (choice === 'clear') next[c.id] = { choice, value: null };
      else if (choice === 'immich') next[c.id] = { choice, value: c.immichValue };
      else {
        const parsed = parseManual(c.id, c.input.value);
        if (parsed.error) {
          c.error.textContent = parsed.error;
          c.error.hidden = false;
          c.input.setAttribute('aria-invalid', 'true');
          c.input.setAttribute('aria-describedby', c.error.id);
          firstBad ||= c.input;
          continue;
        }
        next[c.id] = { choice, value: parsed.value };
      }
    }
    if (firstBad) {
      firstBad.focus();
      return;
    }
    onApply(Object.keys(next).length ? next : null);
  });
  return form;
}

// What happened to the plan in the compressed photo. blob: the candidate,
// with `metadata` after a checked write. error: a MetadataWriteError.
export function renderWriteStatus(container, { plan, blob, error, pending }) {
  container.replaceChildren();
  container.hidden = !plan;
  if (!plan) return;
  if (error) {
    container.className = 'metadata-write-status is-failed';
    container.append(el('p', null, `The changes could not be written: ${error.message}`));
    if (error.problems?.length) {
      const ul = el('ul');
      for (const p of error.problems) ul.append(el('li', null, p));
      container.append(ul);
    }
    container.append(el('p', 'field-note', 'The compressed photo is not offered until the changes are fixed or discarded.'));
    return;
  }
  if (pending || !blob?.metadata) {
    container.className = 'metadata-write-status';
    container.append(el('p', null, 'Writing the changes into the compressed photo…'));
    return;
  }
  const m = blob.metadata;
  container.className = 'metadata-write-status is-ok';
  container.append(el('p', null, m.fields.length
    ? 'Written into the compressed photo and read back by ExifTool:'
    : 'Nothing to write: the compressed photo holds none of the values to remove.'));
  if (m.fields.length) {
    const dl = el('dl', 'metadata-readback');
    for (const f of m.fields) dl.append(el('dt', null, f.label), el('dd', null, f.display ?? 'Removed'));
    container.append(dl);
    container.append(el('p', 'field-note', `Image data unchanged (SHA-256 ${m.imageDataSha256.slice(0, 16)}…). No other tag changed.`));
  }
}
