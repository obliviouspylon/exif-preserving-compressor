// Turns selected Immich assets into queue entries for the compressor (A04).
//
// Each original is downloaded unedited and verified (verify-original.js)
// before it becomes a File. A download that fails a check is reported and
// never reaches the queue. Nothing is written to Immich.
import { immich as defaultClient } from './client.js';

export const DOWNLOAD_CONCURRENCY = 2;
// Above this total the browser may run short of memory, so the gallery asks
// first. Every original stays in memory until the page is closed or reset.
export const LARGE_IMPORT_BYTES = 2 * 1024 ** 3;

const FAILURE_TEXT = {
  http: 'Immich refused the download',
  html: 'A web page came back instead of the photo',
  truncated: 'The download was incomplete',
  size: 'The size differs from what Immich records',
  type: 'The file type differs from what Immich records',
  'checksum-missing': 'Immich has no checksum to verify against',
  checksum: 'The checksum differs, so the bytes changed on the way',
  timeout: 'The download timed out',
  network: 'The connection failed',
};
export const failureLabel = code => FAILURE_TEXT[code] || 'The download failed';

// summaries: gallery-model summarize() results. Unsupported items are skipped
// and listed. Returns { entries, failed, skipped }, where each entry is
// { file, source } for handleUploadQueue.
export async function importAssets(summaries, { client = defaultClient, signal, onProgress = () => {}, serverVersion = null, scope = null } = {}) {
  const skipped = summaries.filter(s => !s.supported).map(s => ({ id: s.id, name: s.name, reason: 'Not a JPEG, PNG or WebP image' }));
  const todo = summaries.filter(s => s.supported);
  const results = new Array(todo.length);
  const failed = [];
  let next = 0;
  let done = 0;
  onProgress({ done, total: todo.length, failed: 0 });

  async function worker() {
    while (next < todo.length) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      const i = next++;
      const s = todo[i];
      let r;
      try {
        r = await client.original(s.id, { checksum: s.checksum, bytes: s.bytes, mime: s.mime }, { signal });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        r = { ok: false, code: err?.kind === 'timeout' ? 'timeout' : 'network', message: err?.message || String(err) };
      }
      if (r.ok) {
        const taken = s.taken ? Date.parse(s.taken) : NaN;
        results[i] = {
          file: new File([r.blob], s.name, { type: r.type, lastModified: Number.isFinite(taken) ? taken : Date.now() }),
          source: {
            kind: 'immich',
            assetId: s.id,
            checksum: s.checksum,
            sha1: r.sha1,
            sha1Verified: true,
            serverVersion,
            scope, // the server and account it came from
            protection: s.protection.map(p => p.code),
          },
        };
      } else {
        failed.push({ id: s.id, name: s.name, code: r.code, label: failureLabel(r.code), message: r.message });
      }
      done++;
      onProgress({ done, total: todo.length, failed: failed.length });
    }
  }

  await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, todo.length) }, worker));
  return { entries: results.filter(Boolean), failed, skipped };
}
