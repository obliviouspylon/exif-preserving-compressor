// A12: the tab closes at each request of one replacement in turn. The journal,
// or an exported copy of it, is enough to end the replacement. Without either,
// no photo is lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atEveryRequest, KEY } from '../helpers/replacement-world.js';
import { memoryStore } from '../helpers/memory-store.js';
import { exportJournal, readJournal } from '../../static/js/immich/journal.js';

// The page is gone: nothing after this request runs, not even a journal step.
const beforeSending = (send, close) => { close(); return new Promise(() => {}); };
const beforeTheAnswer = async (send, close) => {
  await (await send()).arrayBuffer();
  return beforeSending(send, close);
};

for (const [name, fault] of Object.entries({ 'before it is sent': beforeSending, 'before its answer': beforeTheAnswer })) {
  test(`a tab closed at any request, ${name}: the journal ends the replacement`, async () => {
    assert.deepEqual(await atEveryRequest(fault, (w, { store, problems }) => w.expectComplete(store, problems)), []);
  });
}

test('browser data cleared as well: an exported journal ends the replacement', async () => {
  assert.deepEqual(await atEveryRequest(beforeTheAnswer, async (w, { store, problems }) => {
    const jobs = [...store.all.values()];
    const text = exportJournal(jobs);
    if (text.includes(KEY)) problems.push('the key is in the exported journal');
    const empty = memoryStore();
    if (jobs.length) for (const job of (await readJournal(text, jobs[0])).jobs) empty.all.set(job.id, job);
    await w.expectComplete(empty, problems);
  }), []);
});

test('browser data cleared and no exported journal: no photo is lost', async () => {
  assert.deepEqual(await atEveryRequest(beforeTheAnswer, (w, { problems }) => w.expectSafe(memoryStore(), problems)), []);
});
