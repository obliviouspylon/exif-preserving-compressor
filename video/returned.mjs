// "Find returned originals" of the video page. A phone that still has a video
// may upload the original again after Immich has emptied its trash. The search
// and the move to the trash are those of the photo app
// (static/js/immich/returned.js), for videos only.
//
// Both run on the server, because a large library takes minutes. The page asks
// how far they are.
import { findReturned, trashReturned } from '../static/js/immich/returned.js';
import { FileError } from './files.mjs';
import { inWords } from './replace.mjs';

const count = (n, one) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
const STEPS = { library: 'Looking through the videos', notes: 'Reading notes', pairs: 'Comparing videos', move: 'Moving originals to the trash' };

export class ReturnedOriginals {
  constructor({ sessions, replacements }) {
    Object.assign(this, { sessions, replacements, tasks: new Map() });
  }

  // The user's last search. It goes with the sign-in that made it.
  taskOf(session) {
    const task = this.tasks.get(session.userId);
    if (!task || task.busy || this.sessions.isLive(task.session)) return task ?? null;
    this.tasks.delete(session.userId);
    return null;
  }

  state(session) {
    const { busy = false, step = null, message = null, pairs = [] } = this.taskOf(session) ?? {};
    return {
      busy, step, message,
      pairs: pairs.map(p => ({ id: p.returnedId, name: p.name, bytes: p.bytes, keptBytes: p.keptBytes, reasons: p.reasons.map(inWords), notes: p.notes.map(inWords) })),
    };
  }

  begin(session, pairs, work) {
    if (this.taskOf(session)?.busy) throw new FileError('A search or a move is already running.');
    if (this.replacements.isBusy(session.userId)) throw new FileError('Wait until the replacements that run are done.');
    const task = { session, pairs, busy: true, step: null, message: null, stop: new AbortController() };
    this.tasks.set(session.userId, task);
    const options = { ...this.replacements.options(session.userId, session.client), type: 'VIDEO', signal: task.stop.signal };
    task.done = work(task, options)
      .catch(e => { task.message = task.stop.signal.aborted ? 'Stopped.' : `It did not finish: ${inWords(e.message)}`; })
      .finally(() => { task.busy = false; });
  }

  find(session) {
    this.begin(session, [], async (task, options) => {
      const onProgress = ({ step, done, total }) => { task.step = `${STEPS[step]}: ${done.toLocaleString('en')}${total ? ` of ${total.toLocaleString('en')}` : ' so far'}.`; };
      const { pairs, scanned, unmarked } = await this.sessions.use(session, () => findReturned({ ...options, onProgress }));
      task.pairs = pairs;
      const left = pairs.filter(p => p.reasons.length).length;
      task.message = [
        pairs.length ? `${count(pairs.length, 'returned original')} found in ${count(scanned, 'video')}.` : `No returned originals found in ${count(scanned, 'video')}.`,
        left && `${left} left out, because something would be lost.`,
        unmarked && `${count(unmarked, 'replaced video')} can only be recognised by this video tool, because Immich did not keep the checksum.`,
      ].filter(Boolean).join(' ');
    });
  }

  // ids: of originals that the last search found and that lose nothing.
  async move(session, ids) {
    const { problem } = await this.replacements.check(session);
    if (problem) throw new FileError(problem);
    const { pairs = [] } = this.taskOf(session) ?? {};
    const list = pairs.filter(p => ids.includes(p.returnedId) && !p.reasons.length);
    if (!list.length) throw new FileError('These originals are not in the last search. Search again.');
    this.begin(session, pairs, async (task, options) => {
      const onProgress = ({ done, total }) => { task.step = `${STEPS.move}: ${done} of ${total}.`; };
      const results = await trashReturned(list, { ...options, onProgress });
      const moved = new Set(results.filter(r => r.ok).map(r => r.pair.returnedId));
      const failed = new Map(results.filter(r => !r.ok).map(r => [r.pair.returnedId, r.message]));
      task.pairs = pairs.filter(p => !moved.has(p.returnedId)).map(p => (failed.has(p.returnedId) ? { ...p, reasons: [failed.get(p.returnedId)] } : p));
      const last = results.at(-1);
      task.message = [
        `${count(moved.size, 'returned original')} moved to the Immich trash.`,
        moved.size && `You can restore ${moved.size === 1 ? 'it' : 'them'} in Immich.`,
        moved.size < list.length && `${list.length - moved.size} not moved.`,
        last?.stop && `It stopped: ${inWords(last.message)}`,
      ].filter(Boolean).join(' ');
    });
  }

  stop(session) {
    this.taskOf(session)?.stop.abort();
  }

  // Nothing has to be finished later: the next search starts from Immich.
  async close() {
    const tasks = [...this.tasks.values()].filter(t => t.busy);
    for (const t of tasks) t.stop.abort();
    let timer;
    await Promise.race([Promise.all(tasks.map(t => t.done)), new Promise(r => { timer = setTimeout(r, 3000); })]);
    clearTimeout(timer);
  }
}
