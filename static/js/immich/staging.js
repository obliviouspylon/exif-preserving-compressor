// Prepares approved photos for replacement (A07): checks the original, the
// new file and the asset in Immich, and stores both files with a snapshot of
// what Immich shows for the photo. Only reads from Immich.
import { immich as defaultClient } from './client.js';
import { stageStore as defaultStore } from './stage-store.js';
import { embeddedDifference } from './embedded-check.js';
import { sha1Hex } from './verify-original.js';
import {
  approvedBlob, fingerprintOf, liveVideoOf, localBlockers, missingPermissions, remoteBlockers, replacementName, replacementType, scopeOf, snapshotOf,
} from './replace-plan.js';
import { readLiveVideo, videoMismatch } from './live-photo.js';
import { sharedAlbumProblem } from './shared-albums.js';
import { findStack } from './stack.js';
import { journalEvent } from './journal.js';
import { ensureDigest, sha256Hex } from '../report.js';
import { encoderFor } from '../jpeg/encoder.js';
import { convertedFailure, planConversion, readPngMetadata, sniffOutput } from '../png/convert.js';
import { isRawProfile } from '../png/text.js';
import { isEmptyPlan, planKey } from '../metadata/plan.js';

const blocked = (fileItem, blockers) => ({ ok: false, fileItem, name: fileItem.name, blockers });

// A converted PNG has to hold every block the new format has a place for. The
// user confirmed the rest when they chose the format.
async function conversionProblem(fileItem, blob) {
  const { target, background } = fileItem.convert;
  const meta = await readPngMetadata(new Uint8Array(await fileItem.fileObj.arrayBuffer()));
  const plan = planConversion(meta, target);
  if (plan.refused) return `${plan.refused}.`;
  if (plan.needsBackground && !background) return 'It has transparent pixels and no background colour was chosen.';
  // Immich may read values from such a text that the app could not decode, so
  // the new photo would lack them. Nothing reads a colour profile there.
  if (meta.texts.some(t => isRawProfile(t.keyword) && !/ ic[cm]$/i.test(t.keyword))) return 'It has EXIF, XMP or IPTC stored as PNG text that cannot be read, or that differs from its other metadata.';
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // ExifTool compared the other tags when it wrote the changes.
  if (blob.metadata?.fields.length) return sniffOutput(bytes) === target ? null : 'The new file does not have the chosen format.';
  const failure = convertedFailure(meta, bytes, target);
  return failure && `${failure}.`;
}

// The bytes themselves, not what the queue remembers about them.
async function fileBlockers(fileItem, blob) {
  const out = [];
  if ((await sha1Hex(fileItem.fileObj)) !== fileItem.source.sha1) out.push('The original in the compressor no longer matches the one from Immich.');
  if ((await sha256Hex(blob)) !== fileItem.evidence.candidateSha256) out.push('The new file no longer matches the one you approved.');
  if (blob.metadata?.fields.length) {
    if (isEmptyPlan(fileItem.metadataPlan) || blob.metadata.planKey !== planKey(fileItem.metadataPlan)) {
      out.push('The metadata changes differ from the ones in the new file.');
    }
  } else if (replacementType(fileItem) === fileItem.type) {
    const difference = embeddedDifference(await fileItem.fileObj.arrayBuffer(), await blob.arrayBuffer());
    if (difference) out.push(`${difference} The metadata must be the original's.`);
  }
  if (replacementType(fileItem) !== fileItem.type) {
    const problem = await conversionProblem(fileItem, blob);
    if (problem) out.push(problem);
  }
  return out;
}

// One approved photo. Returns { ok: true, job } or { ok: false, blockers }.
export async function preparePhoto(fileItem, { client = defaultClient, store = defaultStore, signal, now = () => new Date().toISOString() } = {}) {
  const info = client.state();
  const scope = scopeOf(info);
  if (!scope) throw new Error('Not connected to Immich.');
  const blob = approvedBlob(fileItem);
  if (blob) {
    await ensureDigest(blob);
    // The decision may have been made before the digest was ready.
    const e = fileItem.evidence;
    if (e && e.candidateSha256 === null && e.candidateGeneration === (blob.generation ?? null)) e.candidateSha256 = blob.sha256;
  }
  const local = localBlockers(fileItem, scope);
  if (local.length) return blocked(fileItem, local);
  const bytes = await fileBlockers(fileItem, blob);
  if (bytes.length) return blocked(fileItem, bytes);
  signal?.throwIfAborted();

  const { assetId } = fileItem.source;
  const canReadFaces = !missingPermissions(info.permissions).includes('face.read');
  const [asset, albums, faces] = await Promise.all([
    client.asset(assetId, { signal }),
    client.albums({ assetId, signal }),
    canReadFaces ? client.faces(assetId, { signal }) : null,
  ]);
  const remote = remoteBlockers(asset, fileItem, scope.accountId);
  if (remote.length) return blocked(fileItem, remote);

  const albumProblem = await sharedAlbumProblem(client, albums, assetId, { signal });
  if (albumProblem) return blocked(fileItem, [albumProblem]);

  const { video, problem } = await readLiveVideo(client, asset.livePhotoVideoId, scope.accountId, { signal });
  const mismatch = problem ?? (video && await videoMismatch(blob, liveVideoOf(video)));
  if (mismatch) return blocked(fileItem, [mismatch]);

  const { stack, problem: stackProblem } = await findStack(client, asset, { signal });
  if (stackProblem) return blocked(fileItem, [stackProblem]);

  const snapshot = snapshotOf(asset, albums, faces, video, stack);
  const e = fileItem.evidence;
  const at = now();
  const job = {
    id: crypto.randomUUID(),
    ...scope,
    state: 'CANDIDATE_STAGED',
    createdAt: at,
    updatedAt: at,
    source: {
      assetId, name: asset.originalFileName, mime: fileItem.type, bytes: fileItem.fileObj.size,
      sha1: fileItem.source.sha1, checksum: asset.checksum,
    },
    candidate: {
      name: replacementName(fileItem, asset.originalFileName), mime: replacementType(fileItem), bytes: blob.size,
      sha1: await sha1Hex(blob), sha256: blob.sha256,
      kind: fileItem.decision === 'accepted_compressed' ? 'compressed' : 'metadata',
      quality: fileItem.decision === 'accepted_compressed' ? blob.qualityTag ?? null : null,
      encoder: fileItem.decision === 'accepted_compressed' && replacementType(fileItem) === 'image/jpeg' ? encoderFor(fileItem) : null,
      score: e.ssimulacra2 ?? null, algorithm: e.algorithm, scope: e.scope,
      metadataFields: (blob.metadata?.fields ?? []).map(({ id, label, display }) => ({ id, label, display, value: fileItem.metadataPlan[id].value })),
    },
    snapshot,
    fingerprint: await fingerprintOf(snapshot),
    immichVersion: info.version,
    backupOfferedAt: null,
    events: [journalEvent('SOURCE_VERIFIED', at), journalEvent('CANDIDATE_STAGED', at)],
  };
  signal?.throwIfAborted();
  // The decision may have changed during the checks.
  if (approvedBlob(fileItem) !== blob || fileItem.evidence !== e) return blocked(fileItem, ['You changed your decision while the photo was being prepared.']);
  await store.stage(job, { original: fileItem.fileObj, candidate: blob });
  fileItem.stagedJobId = job.id;
  return { ok: true, fileItem, name: fileItem.name, job };
}

// Several photos, one at a time, because each check holds two whole files in
// memory. A photo that fails to be read or stored does not stop the others.
export async function preparePhotos(fileItems, { onProgress = () => {}, signal, ...options } = {}) {
  const results = [];
  for (const fileItem of fileItems) {
    onProgress({ done: results.length, total: fileItems.length });
    signal?.throwIfAborted();
    try {
      results.push(await preparePhoto(fileItem, { ...options, signal }));
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      results.push(blocked(fileItem, [err?.name === 'QuotaExceededError' ? 'The browser has no room left to store it.' : err?.message || String(err)]));
    }
  }
  onProgress({ done: results.length, total: fileItems.length });
  return results;
}
