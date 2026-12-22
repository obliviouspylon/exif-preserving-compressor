// Compares the metadata inside many originals with Immich's values (spec,
// Phase 4 section 4.3, ticket M02b). Each original is downloaded, verified,
// read by ExifTool on the photo server and then let go. Read only.
import { immich as defaultClient } from './client.js';
import { readEmbeddedMetadata } from '../metadata/read.js';
import { compareMetadata, normalizeEmbedded, normalizeImmich } from '../metadata/normalize.js';

export const SCAN_CONCURRENCY = 2;

// The fields a mismatch is about: the ones this app can write into a photo.
// Immich often guesses a UTC offset the file does not hold, so an offset
// counts only when both have one and they differ.
const COUNTS = {
  date: ['conflict', 'missing-file', 'missing-immich'],
  offset: ['conflict'],
  gps: ['conflict', 'missing-file', 'missing-immich'],
  description: ['conflict', 'missing-file', 'missing-immich'],
};

// rows: compareMetadata's answer. Returns { status, fields } with the labels
// of the fields that differ.
export function scanResult(rows) {
  const fields = rows.filter(r => COUNTS[r.id]?.includes(r.status)).map(r => r.label);
  return { status: fields.length ? 'mismatch' : 'match', fields };
}

// Calls onResult({ item, status, fields, message }) for each supported item
// as it finishes: status is 'match', 'mismatch' or 'failed'. One photo's
// failure does not stop the others. Rejects with AbortError when cancelled.
export async function scanMetadata(items, {
  client = defaultClient, read = readEmbeddedMetadata, signal, onResult = () => {}, onProgress = () => {},
} = {}) {
  const todo = items.filter(i => i.supported);
  const counts = { match: 0, mismatch: 0, failed: 0 };
  let next = 0;
  let done = 0;
  onProgress({ done, total: todo.length, ...counts });

  async function scanOne(item) {
    const [original, asset] = await Promise.all([
      client.original(item.id, { checksum: item.checksum, bytes: item.bytes, mime: item.mime }, { signal }),
      client.asset(item.id, { signal }),
    ]);
    if (!original.ok) throw new Error(original.message || original.code);
    const { tags } = await read(original.blob, { signal });
    return scanResult(compareMetadata(normalizeEmbedded(tags), normalizeImmich(asset)));
  }

  async function worker() {
    while (next < todo.length) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      const item = todo[next++];
      let result;
      try {
        result = await scanOne(item);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw new DOMException('Cancelled', 'AbortError');
        result = { status: 'failed', fields: [], message: err?.message || String(err) };
      }
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      counts[result.status]++;
      done++;
      onResult({ item, message: null, ...result });
      onProgress({ done, total: todo.length, ...counts });
    }
  }

  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, todo.length) }, worker));
  return { total: todo.length, skipped: items.length - todo.length, ...counts };
}
