// Reads what a video file contains (spec, Phase 5 section 5.5, step 1).
import { stat } from 'node:fs/promises';
import { run } from './tools.mjs';

// Only the MP4 reader, and only local files: a playlist renamed to .mp4
// cannot make ffmpeg open other files or addresses.
export const INPUT = ['-protocol_whitelist', 'file', '-f', 'mov'];

// A filter that labels frames with the colours the container names. Some
// screen recordings name others inside the video stream. It changes no pixel.
export function colourLabel(video) {
  const parts = [['range', video.range], ['color_primaries', video.primaries], ['color_trc', video.transfer], ['colorspace', video.matrix]]
    .filter(([, value]) => value && value !== 'unknown').map(([key, value]) => `${key}=${value}`);
  return parts.length ? `setparams=${parts.join(':')}` : 'null';
}

// How HDR video stores brightness: PQ (HDR10, HDR10+) or HLG.
const HDR_TRANSFERS = ['smpte2084', 'arib-std-b67'];
export const isHdr = video => HDR_TRANSFERS.includes(video.transfer);

const ratio = text => {
  const [a, b = 1] = String(text ?? '').split('/').map(Number);
  return a > 0 && b > 0 ? a / b : 0;
};

export function parseProbe(json) {
  const streams = (json.streams || []).map(s => ({
    index: s.index,
    type: s.codec_type || 'unknown',
    codec: s.codec_name || 'unknown',
    sound: s.codec_type === 'audio' ? `${s.channels} channels, ${s.sample_rate} Hz` : null,
    start: Number(s.start_time) || 0,
    attachedPicture: s.disposition?.attached_pic === 1,
  }));
  const v = (json.streams || []).find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const side = v?.side_data_list || [];
  return {
    streams,
    duration: Number(json.format?.duration) || 0,
    start: Number(json.format?.start_time) || 0,
    video: v ? {
      index: v.index,
      codec: v.codec_name,
      width: v.width,
      height: v.height,
      pixelFormat: v.pix_fmt || 'unknown',
      range: v.color_range || 'unknown',
      primaries: v.color_primaries || 'unknown',
      transfer: v.color_transfer || 'unknown',
      matrix: v.color_space || 'unknown',
      aspect: !v.sample_aspect_ratio || v.sample_aspect_ratio === '0:1' ? '1:1' : v.sample_aspect_ratio,
      fieldOrder: v.field_order || 'unknown',
      rotation: Number(side.find(s => s.rotation !== undefined)?.rotation ?? 0),
      sideData: side.map(s => s.side_data_type),
      declaredRate: ratio(v.r_frame_rate),
      averageRate: ratio(v.avg_frame_rate),
      timescale: Number(String(v.time_base).split('/')[1]) || 0,
    } : null,
  };
}

// Lines of "pts_time,size,flags". Packets an edit list hides carry a D.
export function parsePackets(text) {
  const frames = [];
  for (const line of text.split(/\r?\n/)) {
    const [t, size, flags = ''] = line.split(',');
    const time = parseFloat(t);
    if (Number.isFinite(time) && !flags.includes('D')) frames.push({ time, size: Number(size) || 0, key: flags.includes('K') });
  }
  return frames.sort((a, b) => a.time - b.time);
}

// What an HDR video says about its brightness: one list per frame, with
// fractions as numbers.
export function parseHdrData(json) {
  const number = value => (/^-?\d+\/\d+$/.test(value) ? value.split('/')[0] / value.split('/')[1] : value);
  return (json.frames || []).map(f => (f.side_data_list || [])
    .filter(s => /mastering|content light|dynamic|dolby|vivid|2094/i.test(s.side_data_type))
    .map(s => JSON.parse(JSON.stringify(s), (_, value) => number(value)))
    .sort((a, b) => a.side_data_type.localeCompare(b.side_data_type)));
}

// AV1 stores the numbers with a little less precision than HEVC.
export function sameHdrData(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-4;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameHdrData(a[k], b[k]));
}

export async function readHdrData(tools, file, { signal } = {}) {
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', ...INPUT, '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=pts:frame_side_data', '-of', 'json', file], { signal, lowPriority: true });
  return parseHdrData(JSON.parse(stdout.toString()));
}

export async function probe(tools, file, { signal } = {}) {
  const base = ['-v', 'error', ...INPUT];
  const [info, packets, stats] = await Promise.all([
    run(tools.ffprobe, [...base, '-show_format', '-show_streams', '-of', 'json', file], { signal }),
    run(tools.ffprobe, [...base, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,size,flags', '-of', 'csv=p=0', file], { signal }),
    stat(file),
  ]);
  return { ...parseProbe(JSON.parse(info.stdout.toString())), frames: parsePackets(packets.stdout.toString()), bytes: stats.size };
}
