// Live photos (A13). Immich keeps the video of a live photo as a hidden asset
// of its own, and the photo holds its ID. The new photo gets the same ID, so
// the video is never copied, uploaded or changed. Immich deletes it only when
// no photo holds its ID any more (AssetService.handleAssetDeletion, v4.0.0).
//
// The video of a motion photo is inside the JPEG as well. Immich takes it out
// of every uploaded file, and looks for an asset with the same bytes. If the
// bytes differ from the linked video, it deletes the linked one, also when the
// original still needs it (MetadataService.applyMotionPhotos). So before an
// upload the new file has to hold exactly the linked video, or none.
import { checksumToHex, sha1Hex } from './verify-original.js';
import { isGone } from './steps.js';

// Reads the video a photo is linked to: { video, problem }, null and null for
// a photo without one.
export async function readLiveVideo(client, videoId, accountId, { signal } = {}) {
  if (!videoId) return { video: null, problem: null };
  let video;
  try {
    video = await client.asset(videoId, { signal });
  } catch (err) {
    if (!isGone(err)) throw err;
    return { video: null, problem: 'The video of this live photo is no longer in Immich.' };
  }
  let problem = null;
  if (video.type !== 'VIDEO' || video.ownerId !== accountId) problem = 'The video of this live photo is not a video of your account.';
  else if (video.isTrashed) problem = 'The video of this live photo is in the trash.';
  else if (video.isOffline) problem = 'Immich cannot find the file of this live photo\'s video.';
  return { video, problem };
}

const MARKS = ['MotionPhoto', 'MicroVideo'];
const SAMSUNG = 'MotionPhoto_Data';

// Where a video of `size` bytes may start: at an MP4 header, after Samsung's
// name for the block, or at the end of the file.
function startsOf(text, size) {
  const starts = new Set([text.length - size]);
  for (let i = text.indexOf('ftyp'); i !== -1; i = text.indexOf('ftyp', i + 4)) starts.add(i - 4);
  for (let i = text.indexOf(SAMSUNG); i !== -1; i = text.indexOf(SAMSUNG, i + 1)) starts.add(i + SAMSUNG.length);
  return [...starts].filter(s => s >= 0 && s + size <= text.length);
}

// Why Immich might swap the linked video for another one after an upload of
// this file, or null. blob: the new file. live: the video
// as the snapshot has it.
export async function videoMismatch(blob, live) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // One character for each byte.
  const text = new TextDecoder('latin1').decode(bytes);
  if (!MARKS.some(m => text.includes(m))) return null;
  const wanted = checksumToHex(live.checksum);
  if (live.bytes) {
    for (const start of startsOf(text, live.bytes)) {
      if ((await sha1Hex(new Blob([bytes.subarray(start, start + live.bytes)]))) === wanted) return null;
    }
  }
  return 'The video inside this motion photo is not the one Immich shows for it, so Immich might delete the one it shows.';
}
