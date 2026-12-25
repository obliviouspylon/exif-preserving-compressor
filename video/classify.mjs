// Says whether the tool can handle a video, with the reason if not (spec,
// Phase 5 section 5.5, step 2). Whatever is not known to work is left alone.
//
// There is no rule that skips videos with a low bitrate: in the trial no
// bitrate separated the clips that shrink from those that do not. The sample
// encodes decide.
const SOURCE_CODECS = ['h264', 'hevc', 'av1'];
const PIXEL_FORMATS = ['yuv420p', 'yuvj420p', 'yuv420p10le'];

// `info` comes from probe(), `boxes` from listBoxes(). Returns null when the
// video is supported, otherwise a sentence.
export function blockReason(info, boxes) {
  const { video: v, streams } = info;
  if (!v) return 'The file has no video.';
  if (streams.some(s => s.attachedPicture) || streams.filter(s => s.type === 'video').length > 1) return 'The file has more than one video or picture track.';
  // mov_text is the subtitle format of MP4 files.
  const other = streams.find(s => s.type !== 'video' && s.type !== 'audio' && s.codec !== 'mov_text');
  if (other) return `The file has a ${other.type} track, which is not supported yet.`;
  if (boxes.tracks !== streams.length) return 'The file has a track that ffmpeg does not list.';
  if (boxes.linkedTracks) return 'The file links its tracks to each other, which is not supported yet.';
  if (!SOURCE_CODECS.includes(v.codec)) return `The video codec ${v.codec} is not supported.`;
  if (v.sideData.some(s => /dovi|dolby|vivid/i.test(s))) return 'Dolby Vision and HDR Vivid are not supported yet.';
  if (!PIXEL_FORMATS.includes(v.pixelFormat)) return `The pixel format ${v.pixelFormat} is not supported yet.`;
  if (!['progressive', 'unknown'].includes(v.fieldOrder)) return 'Interlaced video is not supported.';
  if (v.width % 2 || v.height % 2 || v.width < 64 || v.height < 64) return `The picture size ${v.width}x${v.height} is not supported.`;
  if (info.frames.length < 10) return 'The video is too short to test.';
  if (boxes.hiddenData) return 'The file holds extra data from its recorder that cannot be carried over.';
  return null;
}
