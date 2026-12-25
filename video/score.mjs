// Takes frames out of videos and scores them with the photo app's
// SSIMULACRA 2.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { colourLabel, INPUT } from './probe.mjs';
import { run, ToolError } from './tools.mjs';

const seek = window => (window ? ['-ss', window.start, '-t', window.length] : []);

// The frames with these numbers as RGBA, not rotated. `window` limits the
// reading to a part of the file.
export async function grabFrames(tools, file, indexes, video, { window, signal } = {}) {
  const size = video.width * video.height * 4;
  const frames = indexes.map(() => new Uint8Array(size));
  let at = 0;
  const { stderr } = await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-noautorotate', ...seek(window), ...INPUT, '-i', file, '-map', '0:v:0',
    '-vf', `select='${indexes.map(n => `eq(n,${n})`).join('+')}',${colourLabel(video)}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
  ], {
    signal,
    lowPriority: true,
    onData(chunk) {
      for (let used = 0; used < chunk.length;) {
        const frame = frames[Math.floor(at / size)];
        if (!frame) throw new ToolError('ffmpeg returned more frames than asked.');
        const n = Math.min(size - (at % size), chunk.length - used);
        frame.set(chunk.subarray(used, used + n), at % size);
        at += n;
        used += n;
      }
    },
  });
  if (at !== size * indexes.length) throw new ToolError('Some frames could not be read.');
  return { frames, errors: stderr };
}

// One frame as a PNG, turned the way a player shows it. `time` comes from
// probe(). Half a millisecond earlier, so rounding cannot skip the frame.
export async function stillImage(tools, file, info, time, { signal } = {}) {
  const { stdout } = await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-ss', Math.max(0, time - info.start - 0.0005).toFixed(6), ...INPUT, '-i', file, '-map', '0:v:0',
    '-vf', colourLabel(info.video), '-frames:v', 1, '-compression_level', 1, '-c:v', 'png', '-pix_fmt', 'rgb24', '-f', 'image2pipe', '-',
  ], { signal });
  if (!stdout.length) throw new ToolError('The frame could not be read.');
  return stdout;
}

export class Scorer {
  constructor(size = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))) {
    this.workers = Array.from({ length: size }, () => new Worker(new URL('./score-worker.mjs', import.meta.url)));
    this.idle = [...this.workers];
    this.waiting = [];
  }

  async score(a, b, { width, height }) {
    const worker = this.idle.pop() ?? await new Promise(resolve => { this.waiting.push(resolve); });
    try {
      return await new Promise((resolve, reject) => {
        const onMessage = value => { worker.off('error', onError); resolve(value); };
        const onError = error => { worker.off('message', onMessage); reject(error); };
        worker.once('message', onMessage);
        worker.once('error', onError);
        worker.postMessage({ a: a.buffer, b: b.buffer, width, height });
      });
    } finally {
      const next = this.waiting.shift();
      if (next) next(worker);
      else this.idle.push(worker);
    }
  }

  // The score of each pair of frames.
  async scoreAll(a, b, size) {
    const scores = await Promise.all(a.map((frame, i) => this.score(frame, b[i], size)));
    if (scores.some(s => !Number.isFinite(s))) throw new ToolError('A frame could not be scored.');
    return scores;
  }

  close() {
    return Promise.all(this.workers.map(w => w.terminate()));
  }
}

const LOOK = { width: 64, height: 36 };

// How dark, detailed and different from the one before each keyframe is.
export async function lookAtKeyframes(tools, file, info, { signal } = {}) {
  const size = LOOK.width * LOOK.height;
  const { stdout } = await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-noautorotate', '-skip_frame', 'nokey', ...INPUT, '-i', file, '-map', '0:v:0',
    '-vf', `scale=${LOOK.width}:${LOOK.height}:flags=area`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { signal, lowPriority: true });
  const keys = info.frames.filter(f => f.key);
  // An edit list can hide a keyframe. Then the times are not certain.
  if (stdout.length !== keys.length * size) return [];
  const start = info.frames[0].time;
  return keys.map((key, k) => {
    const frame = stdout.subarray(k * size, (k + 1) * size);
    const before = k ? stdout.subarray((k - 1) * size, k * size) : null;
    let sum = 0;
    let detail = 0;
    let motion = 0;
    for (let i = 0; i < size; i++) {
      sum += frame[i];
      if (i % LOOK.width) detail += Math.abs(frame[i] - frame[i - 1]);
      if (before) motion += Math.abs(frame[i] - before[i]);
    }
    return { time: key.time - start, dark: -sum / size, detail: detail / size, motion: motion / size };
  });
}
