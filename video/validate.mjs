// Checks a finished file against the original before it is offered (spec,
// Phase 5 section 5.5, step 9).
import { INPUT } from './probe.mjs';
import { run } from './tools.mjs';

const SAME = ['width', 'height', 'range', 'primaries', 'transfer', 'matrix', 'aspect', 'rotation'];
const MAX_SHIFT = 0.001;
// The start of a track is stored in steps of 1 ms.
const MAX_TRACK_SHIFT = 0.002;

// Compares two probe results. Returns a list of problems.
export function compareVideos(original, output) {
  const problems = [];
  const kinds = info => info.streams.map(s => (s.type === 'video' ? 'video' : `${s.type} ${s.codec}`)).join(', ');
  if (kinds(original) !== kinds(output)) problems.push(`The tracks differ: ${kinds(original)} became ${kinds(output)}.`);
  original.streams.forEach((s, i) => {
    const other = output.streams[i];
    if (s.sound !== other?.sound) problems.push(`The sound changed from ${s.sound} to ${other?.sound}.`);
    if (other && s.type !== 'video' && Math.abs(s.start - other.start) > MAX_TRACK_SHIFT) problems.push(`Track ${i + 1} starts at ${other.start} seconds instead of ${s.start}.`);
  });
  if (!output.video) return problems;
  for (const key of SAME) if (original.video[key] !== output.video[key]) problems.push(`The ${key} changed from ${original.video[key]} to ${output.video[key]}.`);
  if (original.frames.length !== output.frames.length) problems.push(`The number of frames changed from ${original.frames.length} to ${output.frames.length}.`);
  else {
    const shift = original.frames.reduce((m, f, i) => Math.max(m, Math.abs(f.time - output.frames[i].time)), 0);
    if (shift > MAX_SHIFT) problems.push(`A frame moved by ${(shift * 1000).toFixed(1)} ms.`);
  }
  const deep = v => /10le$/.test(v.pixelFormat);
  if (deep(original.video) !== deep(output.video)) problems.push('The bit depth changed.');
  if (Math.abs(original.duration - output.duration) > Math.max(0.05, 1.5 / (original.video.averageRate || 30))) problems.push(`The duration changed from ${original.duration} to ${output.duration} seconds.`);
  return problems;
}

// Decodes everything. Returns ffmpeg's error text, empty when there is none,
// and the number of video frames.
export async function decodeAll(tools, file, { signal } = {}) {
  let rest = '';
  let frames = 0;
  const { stderr } = await run(tools.ffmpeg, ['-v', 'error', '-nostdin', '-noautorotate', ...INPUT, '-i', file, '-map', '0:v:0', '-map', '0:a?', '-fps_mode', 'passthrough', '-enc_time_base', 'demux', '-f', 'framecrc', '-'], {
    signal,
    lowPriority: true,
    onData(chunk) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) if (line.startsWith('0,')) frames++;
    },
  });
  return { errors: stderr, frames };
}

// A hash of the audio as stored, without decoding it.
export async function audioHash(tools, file, { signal } = {}) {
  const { stdout } = await run(tools.ffmpeg, ['-v', 'error', '-nostdin', ...INPUT, '-i', file, '-map', '0:a', '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'], { signal });
  return stdout.toString().trim();
}

// Every subtitle as stored, with its time.
export async function readSubtitles(tools, file, { signal } = {}) {
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', ...INPUT, '-select_streams', 's', '-show_entries', 'packet=stream_index,pts_time,duration_time,data_hash', '-show_data_hash', 'sha256', '-of', 'csv=p=0', file], { signal });
  return stdout.toString().trim();
}
