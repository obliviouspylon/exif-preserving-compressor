// A photo of the mock library as the staging step leaves it, for the tests of
// the steps after it.
import { createHash } from 'node:crypto';
import { uuid } from './mock-immich.js';
import { fingerprintOf, scopeOf, snapshotOf } from '../../static/js/immich/replace-plan.js';
import { journalEvent } from '../../static/js/immich/journal.js';

export const sha = (kind, bytes) => createHash(kind).update(bytes).digest('hex');

// A prepared record for asset n, whose new file is the original with a
// changed last byte: a real JPEG with another checksum.
export async function preparedJob({ client, store, mock }, n, { metadataFields = [] } = {}) {
  const scope = scopeOf(client.state());
  const id = uuid('asset', n);
  const [asset, albums, faces] = await Promise.all([client.asset(id), client.albums({ assetId: id }), client.faces(id)]);
  const video = asset.livePhotoVideoId ? await client.asset(asset.livePhotoVideoId) : null;
  const original = Buffer.from(mock.state.assets.find(a => a.dto.id === id).bytes);
  const candidate = Buffer.concat([original.subarray(0, original.length - 20), original.subarray(original.length - 10)]);
  const snapshot = snapshotOf(asset, albums, faces, video);
  const at = '2026-12-23T10:00:00.000Z';
  const job = {
    id: `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...scope, state: 'CANDIDATE_STAGED', createdAt: at, updatedAt: at,
    source: { assetId: id, name: asset.originalFileName, mime: asset.originalMimeType, bytes: original.length, sha1: sha('sha1', original), checksum: asset.checksum },
    candidate: { name: asset.originalFileName, mime: asset.originalMimeType, bytes: candidate.length, sha1: sha('sha1', candidate), sha256: sha('sha256', candidate), kind: 'compressed', score: 90, metadataFields },
    snapshot, fingerprint: await fingerprintOf(snapshot), events: [journalEvent('CANDIDATE_STAGED', at)],
  };
  await store.stage(job, { original: new Blob([original]), candidate: new Blob([candidate], { type: asset.originalMimeType }) });
  return job;
}
