// Takes frames out of videos and scores them with the photo app's
// SSIMULACRA 2.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { colourLabel, INPUT, isHdr } from './probe.mjs';
import { run, ToolError } from './tools.mjs';

// SSIMULACRA 2 reads normal 8-bit pictures. An HDR frame becomes two of them:
// one shows light up to 203 nits, where most of an HDR picture lies, and one
// up to 1000 nits for the highlights. The colours keep their HDR primaries,
// so nothing is cut off at the edge of a smaller colour space.
const HDR_VIEWS = [203, 1000];
const viewsOf = video => (isHdr(video) ? HDR_VIEWS.length : 1);
const toViews = video => (isHdr(video)
  ? `,split=${HDR_VIEWS.length}${HDR_VIEWS.map((_, i) => `[i${i}]`).join('')};${HDR_VIEWS.map((nits, i) => `[i${i}]zscale=t=iec61966-2-1:npl=${nits}:m=gbr:r=full,format=gbrp[o${i}]`).join(';')};${HDR_VIEWS.map((_, i) => `[o${i}]`).join('')}vstack=inputs=${HDR_VIEWS.length}`
  : '');

const seek = window => (window ? ['-ss', window.start, '-t', window.length] : []);

// The frames with these numbers as RGBA, not rotated. An HDR frame holds its
// two views one after the other. `window` limits the reading to a part of the
// file.
export async function grabFrames(tools, file, indexes, video, { window, signal } = {}) {
  const size = video.width * video.height * 4 * viewsOf(video);
  const frames = indexes.map(() => new Uint8Array(size));
  let at = 0;
  const { stderr } = await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-noautorotate', ...seek(window), ...INPUT, '-i', file, '-map', '0:v:0',
    '-vf', `select='${indexes.map(n => `eq(n,${n})`).join('+')}',${colourLabel(video)}${toViews(video)}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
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

// HDR on a normal screen: bright parts are compressed, not cut off.
const HDR_STILL = ',zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=iec61966-2-1:m=gbr:r=full,format=gbrp';

// One frame as a PNG, turned the way a player shows it. `time` comes from
// probe(). Half a millisecond earlier, so rounding cannot skip the frame.
export async function stillImage(tools, file, info, time, { signal } = {}) {
  const { stdout } = await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-ss', Math.max(0, time - info.start - 0.0005).toFixed(6), ...INPUT, '-i', file, '-map', '0:v:0',
    '-vf', `${colourLabel(info.video)}${isHdr(info.video) ? HDR_STILL : ''}`, '-frames:v', 1, '-compression_level', 1, '-c:v', 'png', '-pix_fmt', 'rgb24', '-f', 'image2pipe', '-',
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

  // The lowest score of the views of one frame.
  async score(a, b, video) {
    const size = video.width * video.height * 4;
    const scores = await Promise.all(Array.from({ length: viewsOf(video) }, (_, k) => this.scorePicture(a.subarray(k * size, (k + 1) * size), b.subarray(k * size, (k + 1) * size), video)));
    return scores.some(s => !Number.isFinite(s)) ? NaN : Math.min(...scores);
  }

  async scorePicture(a, b, { width, height }) {
    const worker = this.idle.pop() ?? await new Promise(resolve => { this.waiting.push(resolve); });
    try {
      return await new Promise((resolve, reject) => {
        const onMessage = value => { worker.off('error', onError); resolve(value); };
        const onError = error => { worker.off('message', onMessage); reject(error); };
        worker.once('message', onMessage);
        worker.once('error', onError);
        // Copied only now, when a worker is free: 4K frames are large.
        const copies = [a, b].map(x => x.slice().buffer);
        worker.postMessage({ a: copies[0], b: copies[1], width, height }, copies);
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
