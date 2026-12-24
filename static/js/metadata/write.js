// Writes a metadata plan into a compressed photo through the photo server
// and checks the result (spec, Phase 4 section 4.5, ticket M03):
// read the photo, write the tags, read the written photo back, compare.
// The source photo is never sent to the writer, only the candidate.
import { readEmbeddedMetadata, MetadataReadError } from './read.js';
import { buildTags, checkWrite, planKey } from './plan.js';
import { correctMainSize } from '../jpeg/extra-data.js';

export class MetadataWriteError extends Error {
  constructor(kind, message, problems = []) {
    super(message);
    this.kind = kind;
    this.problems = problems;
  }
}

export async function writeTags(blob, tags, { fetchImpl = (...a) => globalThis.fetch(...a), base = globalThis.location?.href, signal } = {}) {
  const form = new FormData();
  form.append('file', blob, 'photo');
  form.append('tags', JSON.stringify(tags));
  let res;
  try {
    res = await fetchImpl(new URL('api/metadata/write', base).href, {
      method: 'POST', body: form, credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new MetadataWriteError('no-server', 'The photo server did not answer.');
  }
  if (!res.ok) {
    let body = null;
    try { body = await res.json(); } catch { /* handled below */ }
    throw new MetadataWriteError(body?.kind || 'failed', body?.message || `The photo server answered ${res.status}.`);
  }
  const written = new Uint8Array(await res.arrayBuffer());
  if (blob.type === 'image/jpeg') correctMainSize(new Uint8Array(await blob.arrayBuffer()), written);
  return new Blob([written], { type: blob.type });
}

// Returns the written Blob with `metadata` = { planKey, fields, changed,
// tags, imageDataSha256 }. Throws MetadataWriteError when the write or its
// check fails; nothing half-written is returned.
export async function applyPlan(blob, plan, options = {}) {
  const type = blob.type;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new MetadataWriteError('unsupported-type', 'Only JPEG, PNG and WebP photos can take metadata changes.');
  try {
    const before = await readEmbeddedMetadata(blob, options);
    let tags;
    try {
      tags = buildTags(plan, before, type);
    } catch (err) {
      throw new MetadataWriteError('plan', err.message);
    }
    if (!Object.keys(tags).length) {
      // Only removals of values the photo does not hold: nothing to write.
      const same = new Blob([blob], { type });
      same.metadata = { planKey: planKey(plan), fields: [], changed: [], tags, imageDataSha256: before.imageDataSha256 };
      return same;
    }
    const written = await writeTags(blob, tags, options);
    written.metadata = await checked(plan, tags, before, written, options);
    return written;
  } catch (err) {
    if (err instanceof MetadataReadError) throw new MetadataWriteError(err.kind, err.message);
    throw err;
  }
}

async function checked(plan, tags, before, written, options) {
  const after = await readEmbeddedMetadata(written, options);
  const check = checkWrite(plan, tags, before, after);
  if (!check.ok) throw new MetadataWriteError('check-failed', 'The written photo did not pass the read-back check.', check.problems);
  return { planKey: planKey(plan), fields: check.fields, changed: check.changed, tags, imageDataSha256: after.imageDataSha256 };
}

// M05: the same check for a photo that got its metadata from another photo's
// checked write (jpeg/extra-data.js, replaceHeader). `tags` are the ones that
// write used and `blob` is the photo without the changes.
export async function checkPlan(blob, written, plan, tags, options = {}) {
  try {
    const before = await readEmbeddedMetadata(blob, options);
    return await checked(plan, tags, before, written, options);
  } catch (err) {
    if (err instanceof MetadataReadError) throw new MetadataWriteError(err.kind, err.message);
    throw err;
  }
}
