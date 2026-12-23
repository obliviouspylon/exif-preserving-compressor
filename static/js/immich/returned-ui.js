// The "Returned originals" window of the library page (A11b).
import { immich } from './client.js';
import { findReturned, trashReturned } from './returned.js';
import { trashProblem } from './trash.js';
import { formatBytes } from '../format.js';

const $ = id => document.getElementById(id);
const findBtn = $('returned-find-btn');
const moveBtn = $('returned-move-btn');
const note = $('returned-note');
const rows = $('returned-rows');
const dialog = $('returned-dialog');
const dialogStart = $('returned-dialog-start');

const count = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

// run(fn): runs fn(signal) as the page's one task. say(text): the status line.
// progress(done, total): the progress bar.
export function initReturned({ run, say, progress, focusStatus }) {
  let pairs = [];
  let chosen = new Set();
  let busy = false;
  let trash = null;

  const movable = () => pairs.filter(p => !p.reasons.length && chosen.has(p.returnedId));

  function row(pair) {
    const li = document.createElement('li');
    const facts = `${pair.name}: original ${formatBytes(pair.bytes)}, compressed photo ${pair.keptBytes === null ? 'of unknown size' : formatBytes(pair.keptBytes)}.`;
    if (pair.reasons.length) {
      li.textContent = `${facts} Left out: ${pair.reasons.join(' ')}`;
      return li;
    }
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = chosen.has(pair.returnedId);
    box.disabled = busy;
    box.addEventListener('change', () => {
      if (box.checked) chosen.add(pair.returnedId);
      else chosen.delete(pair.returnedId);
      renderButtons();
    });
    label.append(box, ` ${[facts, ...pair.notes].join(' ')}`);
    li.append(label);
    return li;
  }

  function renderButtons() {
    const info = immich.state();
    const n = movable().length;
    const problem = info.connected && pairs.length ? trashProblem(info, trash) : null;
    findBtn.disabled = busy || !info.connected;
    moveBtn.hidden = pairs.every(p => p.reasons.length);
    moveBtn.disabled = busy || !n || !!problem;
    moveBtn.textContent = `Move ${count(n, 'returned original')} to the trash…`;
    note.hidden = !problem;
    note.textContent = problem ? `Originals cannot go to the trash now. ${problem}` : '';
  }
  function render() {
    rows.replaceChildren(...pairs.map(row));
    renderButtons();
  }
  function show(next) {
    pairs = next;
    chosen = new Set(next.map(p => p.returnedId));
    render();
  }

  const STEP_TEXT = {
    library: p => `Looking through the library: ${count(p.done, 'photo')} so far…`,
    notes: p => `Reading notes: ${p.done.toLocaleString()} of ${p.total.toLocaleString()} done…`,
    pairs: p => `Comparing photos: ${p.done.toLocaleString()} of ${p.total.toLocaleString()} done…`,
  };

  findBtn.addEventListener('click', async () => {
    show([]);
    let end;
    try {
      const r = await run(async signal => {
        trash = await immich.trashSettings({ signal }).catch(err => {
          if (err?.name === 'AbortError') throw err;
          return null;
        });
        return findReturned({ signal, onProgress: p => {
          progress(p.total ? p.done : 0, p.total ?? 1);
          say(STEP_TEXT[p.step](p));
        } });
      });
      show(r.pairs);
      const left = r.pairs.filter(p => p.reasons.length).length;
      end = r.pairs.length
        ? `${count(r.pairs.length, 'returned original')} found in ${count(r.scanned, 'photo')}.${left ? ` ${left.toLocaleString()} left out, because something would be lost.` : ''}`
        : `No returned originals found in ${count(r.scanned, 'photo')}.`;
      if (r.unmarked) end += ` ${count(r.unmarked, 'replaced photo')} can only be recognised in this browser so far. Connect with "Replace originals" and search again to save the checksums in Immich.`;
    } catch (err) {
      end = err?.name === 'AbortError' ? 'The search was stopped.' : `The search failed: ${err?.message || err}`;
    }
    say(end);
    focusStatus();
  });

  moveBtn.addEventListener('click', () => {
    const list = movable();
    $('returned-dialog-summary').textContent = `${count(list.length, 'original')}, ${formatBytes(list.reduce((n, p) => n + p.bytes, 0))}, in ${immich.state().server} as ${immich.state().account.email}. Immich deletes them for good after ${count(trash.days, 'day')} in the trash.`;
    dialogStart.textContent = `Move ${count(list.length, 'original')}`;
    dialog.showModal();
  });
  $('returned-dialog-cancel').addEventListener('click', () => dialog.close());

  dialogStart.addEventListener('click', async () => {
    dialog.close();
    const list = movable();
    if (busy || !list.length) return;
    let end;
    try {
      const results = await run(signal => trashReturned(list, { signal, onProgress: ({ done, total }) => {
        progress(done, total);
        say(`Comparing photos and moving originals to the trash: ${done.toLocaleString()} of ${total.toLocaleString()} done…`);
      } }));
      const moved = new Set(results.filter(r => r.ok).map(r => r.pair.returnedId));
      const failed = new Map(results.filter(r => !r.ok).map(r => [r.pair.returnedId, r.message]));
      show(pairs.filter(p => !moved.has(p.returnedId)).map(p => (failed.has(p.returnedId) ? { ...p, reasons: [failed.get(p.returnedId)] } : p)));
      document.dispatchEvent(new Event('librarychange'));
      end = `${count(moved.size, 'returned original')} moved to the Immich trash. You can restore ${moved.size === 1 ? 'it' : 'them'} in Immich.`;
      if (moved.size < list.length) end += ` ${(list.length - moved.size).toLocaleString()} not moved.`;
      if (results.at(-1)?.stop) end += ` It stopped: ${results.at(-1).message}`;
    } catch (err) {
      end = `The move to the trash did not start: ${err?.message || err}`;
    }
    say(end);
    focusStatus();
  });

  return {
    setBusy(value) {
      if (busy === value) return;
      busy = value;
      render();
    },
    // After a new connection or a disconnect: the list belongs to one account.
    clear() {
      $('returned-status').textContent = '';
      if ($('returned-page').open) $('returned-page').close();
      if (dialog.open) dialog.close();
      show([]);
    },
  };
}
