// Asks the photo server for a file's embedded metadata (M01b route). Server
// mode only; the caller checks that ExifTool is available first.
export class MetadataReadError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export async function readEmbeddedMetadata(blob, { fetchImpl = (...a) => globalThis.fetch(...a), base = globalThis.location?.href, signal } = {}) {
  let res;
  try {
    res = await fetchImpl(new URL('api/metadata/read', base).href, {
      method: 'POST',
      headers: { 'content-type': ['image/jpeg', 'image/png', 'image/webp'].includes(blob.type) ? blob.type : 'application/octet-stream' },
      body: blob,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new MetadataReadError('no-server', 'The photo server did not answer.');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Handled below.
  }
  if (!res.ok) throw new MetadataReadError(body?.kind || 'failed', body?.message || `The photo server answered ${res.status}.`);
  if (!body || typeof body.tags !== 'object') throw new MetadataReadError('failed', 'The photo server sent an answer this page does not understand.');
  return body;
}
