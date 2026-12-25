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

const ratio = text => {
  const [a, b = 1] = String(text ?? '').split('/').map(Number);
  return a > 0 && b > 0 ? a / b : 0;
};

export function parseProbe(json) {
  const streams = (json.streams || []).map(s => ({
    index: s.index,
    type: s.codec_type || 'unknown',
    codec: s.codec_name || 'unknown',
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

export async function probe(tools, file, { signal } = {}) {
  const base = ['-v', 'error', ...INPUT];
  const [info, packets, stats] = await Promise.all([
    run(tools.ffprobe, [...base, '-show_format', '-show_streams', '-of', 'json', file], { signal }),
    run(tools.ffprobe, [...base, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,size,flags', '-of', 'csv=p=0', file], { signal }),
    stat(file),
  ]);
  return { ...parseProbe(JSON.parse(info.stdout.toString())), frames: parsePackets(packets.stdout.toString()), bytes: stats.size };
}
