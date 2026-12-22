// Metadata-only mode (spec, Phase 4 ticket M04): the photo's changes written
// into a copy of the original file, without encoding the picture again. The
// same check as for a compressed photo applies (plan.js, checkWrite): the
// image data must be identical and no other tag may change.
import { applyPlan } from './write.js';
import { isEmptyPlan, planKey } from './plan.js';
import { ensureDigest } from '../report.js';

// Returns the photo's entry { key, blob, error, promise }, starting the write
// when there is none for its current plan. The promise resolves to the Blob
// or rejects with the error; blob and error are set by then. Null without a plan.
export function metadataOnly(fileItem, { apply = applyPlan } = {}) {
  if (isEmptyPlan(fileItem.metadataPlan)) return null;
  const key = planKey(fileItem.metadataPlan);
  const current = fileItem.metadataOnly;
  if (current && current.key === key && !current.error) return current;
  const entry = { key, blob: null, error: null, promise: null };
  // The type comes from the file's own signature, not from its name.
  const copy = new Blob([fileItem.fileObj], { type: fileItem.type });
  entry.promise = apply(copy, fileItem.metadataPlan).then(async blob => {
    await ensureDigest(blob);
    entry.blob = blob;
    return blob;
  }, err => {
    entry.error = err;
    throw err;
  });
  entry.promise.catch(() => {}); // shown from entry.error
  fileItem.metadataOnly = entry;
  return entry;
}
