// Tells other modules that the user changed or withdrew the decision on a
// photo. A photo prepared for Immich (immich/staging.js) holds the exact file
// that was approved, so it is dropped as soon as that approval ends.
const listeners = new Set();

export function onApprovalChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function approvalChanged(fileItem) {
  for (const fn of listeners) fn(fileItem);
}
