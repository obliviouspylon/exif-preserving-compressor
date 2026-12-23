// Phase 2 O05: the batch queue, with fake jobs and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, batchLimits, queueState, batchSummary } from '../../static/js/optimizer/batch.js';
import { runSearch } from '../../static/js/optimizer/search.js';
import { DEFAULT_POLICY } from '../../static/js/optimizer/policy.js';

const file = (name, extra = {}) => ({ name, size: 1000, decision: 'pending', ...extra });
const tick = () => new Promise(r => setImmediate(r));
async function settle(n = 20) { for (let i = 0; i < n; i++) await tick(); }

// A job that finishes when the test says so, and records its gate.
function fakeJobs() {
  const started = [];
  const run = (fileItem, gate) => {
    let finish;
    const promise = new Promise(r => { finish = r; });
    const job = {
      fileItem, gate, cancelled: false, promise,
      finish(status = 'recommended') {
        fileItem.optimizer = { status, result: { best: { finalBytes: 400 } } };
        finish({ status });
      },
      cancel() { job.cancelled = true; job.finish('cancelled'); },
    };
    fileItem.optimizer = { status: 'optimizing' };
    started.push(job);
    return job;
  };
  return { run, started };
}

test('runs one image at a time, in order', async () => {
  const { run, started } = fakeJobs();
  const files = [file('a'), file('b'), file('c')];
  const batch = createBatch({ run, sleep: tick });
  assert.equal(batch.start(files), true);
  await settle();
  assert.deepEqual(started.map(j => j.fileItem.name), ['a']);
  assert.equal(queueState(files[1]), 'queued');
  started[0].finish();
  await settle();
  assert.deepEqual(started.map(j => j.fileItem.name), ['a', 'b']);
  started[1].finish();
  await settle();
  started[2].finish();
  await settle();
  assert.equal(batch.state().status, 'done');
  assert.equal(batch.state().finished, 3);
});

test('runs several images at a time, and skip cancels the one that has run longest', async () => {
  const { run, started } = fakeJobs();
  const files = ['a', 'b', 'c', 'd'].map(n => file(n));
  const batch = createBatch({ run, limits: { images: 2, megapixels: 100 }, sleep: tick });
  batch.start(files);
  await settle();
  assert.deepEqual(started.map(j => j.fileItem.name), ['a', 'b']);
  assert.deepEqual(batch.state().running, [files[0], files[1]]);
  started[1].finish(); // out of order
  await settle();
  assert.deepEqual(started.map(j => j.fileItem.name), ['a', 'b', 'c']);
  assert.equal(batch.state().current, files[0]);
  batch.skip();
  await settle();
  assert.deepEqual(started.map(j => j.cancelled), [true, false, false, false]);
  started[2].finish();
  assert.notEqual(batch.state().status, 'done');
  started[3].finish();
  await settle();
  assert.equal(batch.state().status, 'done');
  assert.equal(batch.state().finished, 4);
});

test('stop cancels every image in progress', async () => {
  const { run, started } = fakeJobs();
  const batch = createBatch({ run, limits: { images: 3, megapixels: 100 }, sleep: tick });
  batch.start(['a', 'b', 'c', 'd'].map(n => file(n)));
  await settle();
  batch.stop();
  await settle();
  assert.deepEqual(started.map(j => j.cancelled), [true, true, true]);
  assert.equal(batch.state().status, 'stopped');
});

test('large images share the megapixel limit, and one above it runs alone', async () => {
  const { run, started } = fakeJobs();
  const files = [60, 60, 30, 150, 10].map((mp, i) => file(String(i), { mp }));
  const batch = createBatch({ run, megapixels: f => f.mp, limits: { images: 4, megapixels: 100 }, sleep: tick });
  batch.start(files);
  await settle();
  assert.equal(started.length, 1); // 60 + 60 is too much
  started[0].finish();
  await settle();
  assert.equal(started.length, 3); // 60 + 30, then 150 waits
  started[1].finish();
  await settle();
  assert.equal(started.length, 3);
  started[2].finish();
  await settle();
  assert.equal(started.length, 4); // 150, alone
  started[3].finish();
  await settle();
  started[4].finish();
  await settle();
  assert.equal(batch.state().status, 'done');
});

test('the limits follow the cores, and little memory means one image at a time', () => {
  assert.equal(batchLimits({ cores: 1 }).images, 1);
  assert.equal(batchLimits({ cores: 4 }).images, 2);
  assert.ok(batchLimits({ cores: 32, memoryGb: 32 }).images <= 4);
  assert.equal(batchLimits({ cores: 16, memoryGb: 4 }).images, 1);
  assert.equal(batchLimits({ cores: undefined, memoryGb: undefined }).images, 1);
});

test('never queues a decided image, and drops one decided while queued', async () => {
  const { run, started } = fakeJobs();
  const files = [file('a'), file('b', { decision: 'accepted_compressed' }), file('c')];
  const eligible = f => f.decision === 'pending';
  const batch = createBatch({ run, eligible, sleep: tick });
  batch.start(files);
  await settle();
  assert.equal(batch.state().total, 2);
  files[2].decision = 'accepted_original'; // the user decides while it waits
  started[0].finish();
  await settle();
  assert.deepEqual(started.map(j => j.fileItem.name), ['a']);
  assert.equal(batch.state().status, 'done');
  assert.equal(queueState(files[2]), 'kept-original');
});

test('pause holds the gate and the next image; resume continues', async () => {
  const { run, started } = fakeJobs();
  const files = [file('a'), file('b')];
  const batch = createBatch({ run, sleep: tick });
  batch.start(files);
  await settle();
  batch.pause();
  let passed = false;
  started[0].gate().then(() => { passed = true; });
  await settle();
  assert.equal(passed, false, 'the running job waits at its gate');
  assert.equal(batch.state().waiting, true);
  started[0].finish();
  await settle();
  assert.equal(started.length, 1, 'no new image starts while paused');
  batch.resume();
  await settle();
  assert.equal(passed, true);
  assert.equal(started.length, 2);
});

test('a busy foreground holds the gate until it is free', async () => {
  const { run, started } = fakeJobs();
  let busy = true;
  const batch = createBatch({ run, foregroundBusy: () => busy, sleep: tick });
  batch.start([file('a')]);
  await settle();
  assert.equal(started.length, 0, 'the first image waits for the foreground');
  busy = false;
  await settle();
  assert.equal(started.length, 1);
});

test('skip cancels the current image and goes on; stop drops the rest', async () => {
  const { run, started } = fakeJobs();
  const files = [file('a'), file('b'), file('c')];
  const batch = createBatch({ run, sleep: tick });
  batch.start(files);
  await settle();
  batch.skip();
  await settle();
  assert.equal(started[0].cancelled, true);
  assert.equal(queueState(files[0]), 'cancelled');
  assert.equal(started.length, 2);
  batch.stop();
  await settle();
  assert.equal(started[1].cancelled, true);
  assert.equal(started.length, 2);
  assert.equal(files[2].batchQueued, false);
  assert.equal(queueState(files[2]), 'not-optimized');
  assert.equal(batch.state().status, 'stopped');
});

test('stop while paused releases the waiting job', async () => {
  const { run, started } = fakeJobs();
  const batch = createBatch({ run, sleep: tick });
  batch.start([file('a'), file('b')]);
  await settle();
  batch.pause();
  let passed = false;
  started[0].gate().then(() => { passed = true; });
  await settle();
  batch.stop();
  await settle();
  assert.equal(passed, true);
  assert.equal(batch.state().status, 'stopped');
});

test('queue states map every optimizer outcome', () => {
  const s = status => queueState(file('x', { optimizer: { status } }));
  assert.equal(queueState(file('x')), 'not-optimized');
  assert.equal(s('optimizing'), 'optimizing');
  assert.equal(s('recommended'), 'recommended');
  assert.equal(s('no-qualifying-result'), 'no-qualifying-result');
  assert.equal(s('budget-exhausted'), 'needs-review');
  assert.equal(s('unsupported'), 'needs-review');
  assert.equal(s('cancelled'), 'cancelled');
  assert.equal(s('error'), 'failed');
  // A decision outranks the optimizer.
  assert.equal(queueState(file('x', { decision: 'accepted_compressed', optimizer: { status: 'recommended' } })), 'accepted');
});

test('the summary adds bytes, keeps projected and actual savings apart, and averages no percentages', () => {
  const files = [
    file('a', { size: 1000, optimizer: { status: 'recommended', result: { best: { finalBytes: 100 } } } }),
    file('b', { size: 100, optimizer: { status: 'recommended', result: { best: { finalBytes: 90 } } } }),
    file('c', { size: 500, decision: 'accepted_compressed', compressedSize: 200 }),
    file('d', { size: 400, decision: 'accepted_original' }),
    file('e', { size: 300 }),
    file('f', { size: 200, optimizer: { status: 'no-qualifying-result', result: { best: null } } }),
  ];
  const s = batchSummary(files);
  assert.equal(s.originalBytes, 2500);
  assert.equal(s.projectedSavedBytes, 910);   // 900 + 10, not (90% + 10%) / 2
  assert.equal(s.actualSavedBytes, 300);
  assert.equal(s.unprocessed, 1);
  assert.equal(s.counts.recommended, 2);
  assert.equal(s.counts['no-qualifying-result'], 1);
});

test('time spent at the gate does not count against the time limit', async () => {
  let clock = 0;
  const runner = {
    async encode(q) { clock += 10; return { quality: q, finalBytes: 100 + q, savedPct: 50, rejected: false, reasons: [], candidateIdentity: `c${q}` }; },
    async full(t) { t.full = { ssimulacra2: 95, colourShift: 0.1 }; t.qualified = true; return t; },
  };
  // Each wait at the gate takes far longer than the whole time limit.
  const gate = async () => { clock += 1_000_000; };
  const policy = { ...DEFAULT_POLICY, mode: 'fast', maxElapsedMs: 1000 };
  const r = await runSearch(runner, policy, { startQuality: 80, gate, now: () => clock });
  assert.notEqual(r.stopReason, 'time limit');
  assert.ok(r.elapsedMs < 1000);
});
