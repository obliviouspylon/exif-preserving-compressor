// A note on each compressed asset in Immich that says which original it came
// from (A11b, spec 10.9). With it, any browser can recognise an original that
// a phone uploaded again. Immich does not show the note anywhere.
import { UUID } from './routes.js';

export const MARK_KEY = 'exif-preserving-compressor.original';

const SHA1 = /^[0-9a-f]{40}$/;

export const markFor = job => ({
  version: 1, originalSha1: job.source.sha1, originalBytes: job.source.bytes, originalAssetId: job.source.assetId, sha1: job.candidate.sha1,
});

// The note among an asset's metadata, or null. sha1 is the checksum of the
// asset it was written for.
export function readMark(items) {
  const v = items.find(i => i.key === MARK_KEY)?.value;
  const ok = v?.version === 1 && SHA1.test(v.originalSha1) && SHA1.test(v.sha1) && v.originalSha1 !== v.sha1 && UUID.test(String(v.originalAssetId));
  return ok ? v : null;
}
const same = (a, b) => a !== null && Object.keys(b).every(k => a[k] === b[k]);

// Writes the note unless it is there, and reads it back. Returns whether
// Immich has it. A photo is replaced without it when this fails, because the
// journal holds the same values.
export async function ensureMark(client, assetId, job, { signal } = {}) {
  const want = markFor(job);
  try {
    if (same(readMark(await client.metadata(assetId, { signal })), want)) return true;
    await client.setMetadata(assetId, MARK_KEY, want);
    return same(readMark(await client.metadata(assetId, { signal })), want);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return false;
  }
}
