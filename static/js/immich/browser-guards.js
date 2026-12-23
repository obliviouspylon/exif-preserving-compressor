// What the browser itself has to provide for a replacement (A08): one tab at
// a time, storage that is not cleared behind the user's back, and room for
// the files. Each function takes the browser object, so Node tests can pass
// their own.

const BATCH_LOCK = 'immich-replace-batch';

export class BusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BusyError';
  }
}

async function exclusive(name, message, fn, locks) {
  if (!locks) throw new Error('This browser has no Web Locks, which keep two tabs from working on the same photos.');
  return locks.request(name, { ifAvailable: true }, lock => {
    if (!lock) throw new BusyError(message);
    return fn();
  });
}

// One tab per browser profile prepares or replaces photos at a time.
export const withBatchLock = (fn, { locks = globalThis.navigator?.locks } = {}) =>
  exclusive(BATCH_LOCK, 'Another tab of this app is preparing or replacing photos. Wait for it to finish.', fn, locks);

// One replacement per original.
export const withAssetLock = (scope, assetId, fn, { locks = globalThis.navigator?.locks } = {}) =>
  exclusive(`immich-replace:${scope.server}:${scope.accountId}:${assetId}`, 'Another tab of this app is working on this photo.', fn, locks);

// Asks the browser to keep the data until the user clears it. Firefox asks
// the user, so this can stay open for as long as they take.
export async function requestPersistence({ storage = globalThis.navigator?.storage } = {}) {
  try {
    return (await storage?.persisted?.()) || (await storage?.persist?.()) || false;
  } catch {
    return false;
  }
}

export async function isPersistent({ storage = globalThis.navigator?.storage } = {}) {
  try {
    return (await storage?.persisted?.()) || false;
  } catch {
    return false;
  }
}

// Whether `bytes` more fit, with a tenth to spare. True when the browser does
// not say, because a write that does not fit fails without losing anything.
export async function hasRoomFor(bytes, { storage = globalThis.navigator?.storage } = {}) {
  try {
    const { quota, usage } = await storage.estimate();
    return !Number.isFinite(quota) || !Number.isFinite(usage) || quota - usage >= bytes * 1.1;
  } catch {
    return true;
  }
}
