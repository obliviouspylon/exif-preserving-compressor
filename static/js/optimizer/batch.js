// ---------------------------------
// BATCH OPTIMIZATION QUEUE (Phase 2, O05)
// ---------------------------------
// Runs optimizations over a list of images. Rules from spec 2.4:
// - Several images at a time, as many as batchLimits() allows for this
//   computer, and fewer when they are large (docs/phase4/parallel-batch.md).
// - The image on screen comes first. Each job waits at its gate, before each
//   encode and each score, while the batch is paused or while the foreground
//   is busy (the slider's encode or the comparison's score).
// - Pause, resume, skip the image that has run longest, and stop.
// - A recommendation is not a review decision. Images the user has decided
//   are never queued, and an image decided while queued is dropped.
//
// No DOM here: the UI passes in how to run one image and how to tell whether
// the foreground is busy, so the unit tests can drive it with fakes.

// The queue states of spec 2.4, in display order.
export const QUEUE_STATES = {
  'not-optimized': 'not optimized',
  queued: 'queued',
  optimizing: 'optimizing',
  recommended: 'recommended',
  'no-qualifying-result': 'no qualifying result',
  'needs-review': 'needs review',
  accepted: 'accepted',
  'kept-original': 'kept original',
  cancelled: 'cancelled',
  failed: 'failed',
};

// The queue state of one image, from its decision and its optimizer result.
export function queueState(fileItem) {
  if (fileItem.decision === 'accepted_compressed') return 'accepted';
  if (fileItem.decision === 'accepted_original' || fileItem.decision === 'accepted_metadata') return 'kept-original';
  if (fileItem.batchQueued) return 'queued';
  const opt = fileItem.optimizer;
  if (!opt) return 'not-optimized';
  switch (opt.status) {
    case 'optimizing': return 'optimizing';
    case 'recommended': return 'recommended';
    case 'no-qualifying-result': return 'no-qualifying-result';
    // Nothing verified, or the file was skipped: the user decides.
    case 'budget-exhausted':
    case 'unsupported': return 'needs-review';
    case 'cancelled': return 'cancelled';
    default: return 'failed';
  }
}

// Totals for the batch summary. Savings are byte sums, never an average of
// percentages. Projected savings come only from verified recommendations
// that are still current; actual savings only from accepted files.
export function batchSummary(files) {
  const counts = Object.fromEntries(Object.keys(QUEUE_STATES).map(k => [k, 0]));
  let originalBytes = 0;
  let projectedSavedBytes = 0;
  let actualSavedBytes = 0;
  for (const f of files) {
    const s = queueState(f);
    counts[s]++;
    originalBytes += f.size;
    if (s === 'recommended' && f.optimizer.result && f.optimizer.result.best) {
      projectedSavedBytes += f.size - f.optimizer.result.best.finalBytes;
    }
    if (s === 'accepted' && f.compressedSize > 0 && f.compressedSize < f.size) {
      actualSavedBytes += f.size - f.compressedSize;
    }
  }
  const unprocessed = counts['not-optimized'] + counts.queued + counts.optimizing + counts.cancelled;
  return { counts, files: files.length, originalBytes, projectedSavedBytes, actualSavedBytes, unprocessed };
}

// How many images to optimize at once. Half the logical cores, at most four,
// leaves room for the page and other programs. megapixels limits the images in
// progress together: one takes up to about 45 MB of memory per megapixel.
// memoryGb is navigator.deviceMemory, which only Chromium has.
export function batchLimits({ cores = 2, memoryGb = 8 } = {}) {
  const images = Math.max(1, Math.min(4, Math.floor(cores / 2)));
  return { images: memoryGb < 8 ? 1 : images, megapixels: 60 };
}

// Options:
//   limits                { images, megapixels } from batchLimits
//   megapixels(fileItem)  the size of one image
//   run(fileItem, gate)   starts one optimization: { promise, cancel }; the
//                         promise never rejects
//   eligible(fileItem)    checked again just before an image starts
//   foregroundBusy()      true while the image on screen needs the CPU
//   onChange()            called on every state change
//   sleep(ms)             tests pass a fake
export function createBatch({
  run,
  limits = { images: 1, megapixels: Infinity },
  megapixels = () => 0,
  eligible = () => true,
  foregroundBusy = () => false,
  onChange = () => {},
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  pollMs = 150,
}) {
  let status = 'idle'; // idle | running | paused | done | stopped
  let paused = false;
  let stopped = false;
  let queue = [];
  const running = []; // { fileItem, job }, longest running first
  let total = 0;
  let finished = 0;
  let waiting = 0; // runs at the gate because of the foreground or a pause

  const changed = () => onChange();

  async function gate() {
    if (stopped || !(paused || foregroundBusy())) return;
    waiting++;
    changed();
    while (!stopped && (paused || foregroundBusy())) await sleep(pollMs);
    waiting--;
    changed();
  }

  // An image larger than the whole limit still runs, alone.
  function hasRoom(fileItem) {
    if (!running.length) return true;
    if (running.length >= limits.images) return false;
    const sum = running.reduce((s, r) => s + megapixels(r.fileItem), 0);
    return sum + megapixels(fileItem) <= limits.megapixels;
  }

  function startOne(fileItem) {
    const entry = { fileItem, job: run(fileItem, gate) };
    running.push(entry);
    entry.done = entry.job.promise.then(() => {
      running.splice(running.indexOf(entry), 1);
      finished++;
      changed();
    });
    changed();
  }

  async function loop() {
    while (queue.length && !stopped) {
      await gate();
      if (stopped) break;
      if (!eligible(queue[0])) {
        queue.shift().batchQueued = false;
        finished++;
        changed();
        continue;
      }
      if (!hasRoom(queue[0])) {
        await Promise.race(running.map(r => r.done));
        continue;
      }
      const fileItem = queue.shift();
      fileItem.batchQueued = false;
      startOne(fileItem);
    }
    await Promise.all(running.map(r => r.done));
    status = stopped ? 'stopped' : 'done';
    paused = false;
    changed();
  }

  return {
    start(files) {
      if (status === 'running' || status === 'paused') return false;
      queue = files.filter(eligible);
      if (!queue.length) return false;
      for (const f of queue) f.batchQueued = true;
      total = queue.length;
      finished = 0;
      stopped = false;
      paused = false;
      status = 'running';
      changed();
      loop();
      return true;
    },
    pause() {
      if (status !== 'running') return;
      paused = true;
      status = 'paused';
      changed();
    },
    resume() {
      if (status !== 'paused') return;
      paused = false;
      status = 'running';
      changed();
    },
    // Cancels the image that has run longest, the one the panel names. The
    // batch goes on.
    skip() {
      if (running.length) running[0].job.cancel();
    },
    // Cancels the images in progress and drops the rest of the queue.
    stop() {
      if (status !== 'running' && status !== 'paused') return;
      stopped = true;
      for (const f of queue) f.batchQueued = false;
      queue = [];
      for (const r of [...running]) r.job.cancel();
      changed();
    },
    state() {
      return {
        status,
        total,
        finished,
        remaining: queue.length,
        current: running.length ? running[0].fileItem : null,
        running: running.map(r => r.fileItem),
        waiting: waiting > 0,
      };
    },
  };
}
