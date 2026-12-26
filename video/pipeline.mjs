// Compresses one video (spec, Phase 5 section 5.5). Returns a result and
// never changes the original. Anything unexpected keeps the original.
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, rm, stat, statfs, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { copyMetadataBoxes, listBoxes, BoxError } from './boxes.mjs';
import { blockReason } from './classify.mjs';
import { addPayloads, readPayloads, samePayloads } from './hdr10plus.mjs';
import { colourLabel, INPUT, isHdr, probe, readHdrData, sameHdrData } from './probe.mjs';
import { changedTags, readTags } from './readback.mjs';
import { grabFrames, lookAtKeyframes } from './score.mjs';
import { DEFAULTS, pickSegments, retryQuality, sampleIndexes, searchQuality, worthIt } from './search.mjs';
import { ENCODER, run } from './tools.mjs';
import { audioHash, compareVideos, decodeAll, readSubtitles } from './validate.mjs';

export const PRESET = 5;
const FRAMES_IN_FULL_CHECK = 12;
const MAX_ENCODER_RATE = 240;

// Settings of the encoder. -enc_time_base demux and the original's timescale
// keep every frame time.
export function encodeArgs(video, q) {
  const args = ['-vf', colourLabel(video), '-c:v', ENCODER, '-preset', PRESET, '-crf', q, '-fps_mode', 'passthrough', '-enc_time_base', 'demux'];
  if (video.pixelFormat === 'yuv420p10le') args.push('-pix_fmt', 'yuv420p10le');
  if (video.timescale) args.push('-video_track_timescale', video.timescale);
  // Screen recordings can declare 90,000 frames per second. SVT-AV1 refuses
  // more than 240. This value changes no frame time.
  if (!(video.declaredRate > 0 && video.declaredRate <= MAX_ENCODER_RATE)) {
    args.push('-svtav1-params', `fps-num=${Math.min(MAX_ENCODER_RATE, Math.max(1, Math.round(video.averageRate || 30)))}:fps-denom=1`);
  }
  return args;
}

const min = list => list.reduce((a, b) => Math.min(a, b), Infinity);

class Kept extends Error {}
const keep = reason => { throw new Kept(reason); };

async function encodeSegment(tools, file, video, window, q, out, signal) {
  await run(tools.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-noautorotate', '-ss', window.start, '-t', window.length, ...INPUT, '-i', file, '-map', '0:v:0', ...encodeArgs(video, q), out], { signal, lowPriority: true });
}

async function encodeWhole(tools, file, info, q, out, { signal, onProgress }) {
  await run(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-y', '-noautorotate', ...INPUT, '-i', file,
    // The tracks in the original's order.
    ...info.streams.flatMap(s => ['-map', `0:${s.index}`]),
    '-c:a', 'copy', '-c:s', 'copy', ...encodeArgs(info.video, q), '-map_metadata', -1, '-fflags', '+bitexact', '-progress', 'pipe:1', '-nostats', out,
  ], {
    signal,
    lowPriority: true,
    onData(chunk) {
      const time = /.*out_time_us=(\d+)/s.exec(chunk.toString())?.[1];
      if (time && info.duration) onProgress?.(Math.min(1, Number(time) / 1e6 / info.duration));
    },
  });
}

async function compress(tools, scorer, input, output, folder, settings, { signal, report }) {
  const before = await stat(input);
  report('Reading');
  const boxes = await listBoxes(input);
  const info = await probe(tools, input, { signal });
  const blocked = blockReason(info, boxes);
  if (blocked) keep(blocked);
  const { video } = info;
  const facts = { width: video.width, height: video.height, codec: video.codec, hdr: isHdr(video), duration: info.duration, frames: info.frames.length };

  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < before.size * 2) keep('There is not enough free disk space for the working files.');

  // Try quality values on short samples.
  const start = info.frames[0].time;
  const span = info.frames.at(-1).time - start + 1 / (video.averageRate || 30);
  const looks = span > 6 ? await lookAtKeyframes(tools, input, info, { signal }) : [];
  const windows = pickSegments(span, looks);
  const perSegment = windows.length > 2 ? 4 : 6;
  const segments = windows.map((window, id) => {
    const inside = info.frames.filter(f => f.time - start >= window.start && f.time - start < window.start + window.length);
    return { id, window, bytes: inside.reduce((n, f) => n + f.size, 0), indexes: sampleIndexes(Math.max(1, inside.length - 2), perSegment) };
  });
  for (const s of segments) s.reference = (await grabFrames(tools, input, s.indexes, video, { window: s.window, signal })).frames;
  const measure = async q => {
    report(`Testing quality ${q}`);
    let bytes = 0;
    const scores = [];
    for (const s of [...segments]) {
      const out = join(folder, `segment-${s.id}.mp4`);
      await encodeSegment(tools, input, video, s.window, q, out, signal);
      const { frames } = await grabFrames(tools, out, s.indexes, video, { signal });
      scores.push(...await scorer.scoreAll(s.reference, frames, video));
      bytes += (await probe(tools, out, { signal })).frames.reduce((n, f) => n + f.size, 0);
      if (min(scores) < settings.limit) {
        // The other samples cannot change the result. Test this one first
        // from now on.
        segments.unshift(...segments.splice(segments.indexOf(s), 1));
        break;
      }
    }
    return { score: min(scores), bytes };
  };
  const search = await searchQuality(measure, settings);
  const tried = Object.fromEntries([...search.tried].map(([q, r]) => [q, Number(r.score.toFixed(1))]));
  if (search.q === null) keep('No tested quality reaches the limit.');
  const sampled = segments.reduce((n, s) => n + s.bytes, 0);
  const estimate = 1 - search.result.bytes / sampled;
  // The samples can be off by some percent, so only a clear loss stops here.
  if (estimate < settings.minSaving - 0.08) keep('A copy of the same quality would not be smaller enough.');
  for (const s of segments) s.reference = null;

  // Encode everything, and check it.
  const indexes = sampleIndexes(info.frames.length, FRAMES_IN_FULL_CHECK);
  const reference = await grabFrames(tools, input, indexes, video, { signal });
  if (reference.errors) keep('The original has errors when it is played.');
  let encoded = join(folder, 'output.mp4');
  let q = search.q;
  let scores;
  for (let attempt = 1; ; attempt++) {
    await encodeWhole(tools, input, info, q, encoded, { signal, onProgress: done => report(`Encoding at quality ${q}`, done) });
    report('Checking');
    scores = await scorer.scoreAll(reference.frames, (await grabFrames(tools, encoded, indexes, video, { signal })).frames, video);
    if (min(scores) >= settings.limit) break;
    const next = attempt === 1 ? retryQuality(q, min(scores), settings) : null;
    if (next === null) keep('The whole video does not reach the quality limit.');
    q = next;
  }
  // HDR10+ data of each frame, which the encoder drops.
  const payloads = isHdr(video) && video.codec === 'hevc' ? await readPayloads(tools, input, video.codec, { signal }) : [];
  const hdr10Plus = payloads.some(Boolean);
  if (hdr10Plus) {
    const plain = encoded;
    encoded = join(folder, 'output-hdr.mp4');
    await addPayloads(plain, encoded, payloads, { signal });
    await rm(plain);
  }
  await copyMetadataBoxes(input, encoded);

  const result = await probe(tools, encoded, { signal });
  if (!worthIt(before.size, result.bytes, settings)) keep('A copy of the same quality would not be smaller enough.');
  const problems = compareVideos(info, result);
  const decoded = await decodeAll(tools, encoded, { signal });
  if (decoded.errors) problems.push('The new file has errors when it is played.');
  if (decoded.frames !== info.frames.length) problems.push(`The new file plays ${decoded.frames} of ${info.frames.length} frames.`);
  if (info.streams.some(s => s.type === 'audio')) {
    const [a, b] = await Promise.all([input, encoded].map(f => audioHash(tools, f, { signal })));
    if (!a || a !== b) problems.push('The audio changed.');
  }
  if (info.streams.some(s => s.type === 'subtitle')) {
    const [a, b] = await Promise.all([input, encoded].map(f => readSubtitles(tools, f, { signal })));
    if (!a || a !== b) problems.push('The subtitles changed.');
  }
  if (isHdr(video)) {
    const [a, b] = await Promise.all([input, encoded].map(f => readHdrData(tools, f, { signal })));
    if (!sameHdrData(a, b)) problems.push('The HDR brightness data would be lost or changed.');
    else if (hdr10Plus && !samePayloads(payloads, await readPayloads(tools, encoded, 'av1', { signal }))) problems.push('The HDR10+ data would be lost or changed.');
  }
  const [tagsBefore, tagsAfter] = await Promise.all([input, encoded].map(f => readTags(tools, f)));
  const changed = changedTags(tagsBefore, tagsAfter);
  if (changed.length) problems.push(`Metadata would be lost or changed: ${changed.join(', ')}.`);
  if (problems.length) keep(problems.join(' '));

  const after = await stat(input);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) keep('The original changed while it was read.');
  signal?.throwIfAborted();
  await publish(encoded, output, before);
  return { status: 'compressed', ...facts, bytes: before.size, newBytes: result.bytes, quality: q, score: min(scores), samples: indexes.map((frame, k) => ({ frame, score: scores[k] })), tried, tags: Object.keys(tagsBefore).length };
}

// Puts the finished file in place in one step and never over another file.
export async function publish(from, to, times) {
  await mkdir(dirname(to), { recursive: true });
  const part = `${to}.part`;
  await copyFile(from, part, constants.COPYFILE_EXCL);
  try {
    await utimes(part, times.atime, times.mtime);
    // link() fails when the name exists, which rename() does not.
    try {
      await link(part, to);
    } catch (e) {
      if (e.code === 'EEXIST') throw e;
      await copyFile(part, to, constants.COPYFILE_EXCL); // no hard links here
      await utimes(to, times.atime, times.mtime);
    }
  } finally {
    await rm(part, { force: true });
  }
}

// { status: 'compressed' | 'kept' | 'failed', reason, ... }. onProgress gets
// { step, done }.
export async function compressVideo({ tools, scorer, input, output, workDir, settings = {}, signal, onProgress = () => {} }) {
  await mkdir(workDir, { recursive: true });
  const folder = await mkdtemp(join(workDir, 'job-'));
  try {
    return await compress(tools, scorer, input, output, folder, { ...DEFAULTS, ...settings }, { signal, report: (step, done = null) => onProgress({ step, done }) });
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e instanceof Kept || e instanceof BoxError) return { status: 'kept', reason: e.message };
    return { status: 'failed', reason: e.message };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
