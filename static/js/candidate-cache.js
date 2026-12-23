// Keeps the compressed photos of images the user has not decided on, so going
// back to one shows it at once instead of compressing it again. The files are
// held in memory, so the ones shown longest ago are dropped above a limit.
// Files the user accepted are never dropped here.
export const KEEP_BYTES = 256 * 1024 * 1024;

let limit = KEEP_BYTES;
let clock = 0;

// Test hook.
export function setKeepBytes(bytes) {
  limit = bytes;
}

export function markShown(fileItem) {
  fileItem.lastShown = ++clock;
}

function droppable(f) {
  if (f.accepting) return { candidate: 0, metadataOnly: 0 }; // Accept All Optimal is using them
  return {
    candidate: f.decision !== 'accepted_compressed' ? f.compressedBlob?.size || 0 : 0,
    metadataOnly: f.decision !== 'accepted_metadata' ? f.metadataOnly?.blob?.size || 0 : 0,
  };
}

// keep: the images on screen and next, which never lose their files.
export function dropOldCandidates(files, keep) {
  let total = 0;
  const held = files
    .map(f => ({ f, ...droppable(f) }))
    .filter(h => h.candidate + h.metadataOnly > 0)
    .sort((a, b) => keep.includes(b.f) - keep.includes(a.f) || (b.f.lastShown || 0) - (a.f.lastShown || 0));
  for (const { f, candidate, metadataOnly } of held) {
    total += candidate + metadataOnly;
    if (total <= limit || keep.includes(f)) continue;
    if (candidate) {
      f.compressedBlob = null;
      f.compressedSize = 0;
    }
    if (metadataOnly) f.metadataOnly = null;
  }
}
