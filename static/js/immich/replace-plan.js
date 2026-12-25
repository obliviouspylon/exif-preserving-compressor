// The rules for replacing photos in Immich (A07 and A08): which approved
// photos may be prepared, what is recorded about each original, and what the
// key and the server must allow. Pure functions, so Node tests can run them.
import { summarize } from './gallery-model.js';
import { sha256Hex } from '../report.js';
import { outputType } from '../output-format.js';
import { convertedName } from '../png/convert.js';
import { COPY_PERMISSIONS, UPLOAD_PERMISSIONS, missingPermissions } from './permissions.js';

export { COPY_PERMISSIONS, REPLACE_PERMISSIONS, UPLOAD_PERMISSIONS, missingPermissions } from './permissions.js';

// What has to be true before an upload may start. Each entry is
// { level: 'ok' | 'warning' | 'blocked', text }.
// trash: { enabled, days, maintenance }, or null when it could not be read.
export function readiness({ info, trash, persistent, jobs, unfinished }) {
  const out = [];
  const add = (level, text) => out.push({ level, text });
  const cannotUpload = missingPermissions(info.permissions, UPLOAD_PERMISSIONS);
  const later = missingPermissions(info.permissions).filter(p => !cannotUpload.includes(p));
  if (info.mode !== 'replace') add('blocked', 'You are connected read only. Disconnect, then connect again with "Replace originals".');
  if (cannotUpload.length) add('blocked', `The API key cannot upload. It also needs: ${cannotUpload.join(', ')}.`);
  const cannotCopy = later.filter(p => COPY_PERMISSIONS.includes(p));
  if (cannotCopy.length) add('warning', `The upload will stop before copying albums, tags and other values. For that the key also needs: ${cannotCopy.join(', ')}.`);
  if (!cannotUpload.length && !cannotCopy.length) {
    add('ok', `The API key can upload photos and copy their Immich values.${later.length ? ` Moving the originals to the trash also needs ${later.join(' and ')}.` : ''}`);
  }
  if (info.versionStatus === 'tested') add('ok', `Immich ${info.version} is a tested version.`);
  else add('warning', `Immich ${info.version} is not a tested version. Try it on photos you can lose first.`);
  if (!trash) add('blocked', 'The trash settings of Immich could not be read.');
  else if (trash.maintenance) add('blocked', 'Immich is in maintenance mode.');
  else if (!trash.enabled || !(trash.days >= 1)) add('blocked', 'The trash is off in Immich, so moving an original there would delete it for good.');
  else add('ok', `Immich keeps originals in the trash for ${trash.days} ${trash.days === 1 ? 'day' : 'days'}.`);
  if (unfinished) add('blocked', `${unfinished} earlier ${unfinished === 1 ? 'upload is' : 'uploads are'} not finished. Check ${unfinished === 1 ? 'it' : 'them'} again first.`);
  if (persistent) add('ok', 'The browser keeps the stored photos until you remove them.');
  else add('warning', 'The browser may delete the stored photos and the journal when the disk is full. Export the journal and download the originals.');
  const without = jobs.filter(j => !j.backupOfferedAt).length;
  if (!jobs.length) add('blocked', 'No photo is prepared.');
  else if (without) add('warning', `${without} of ${jobs.length} originals have not been downloaded as a ZIP. The only copies are in Immich and in this browser.`);
  else add('ok', 'A ZIP of the originals was handed to the browser as a download. Check that it opens.');
  return out;
}

// Whose library a record belongs to. Two users of one browser never see each
// other's records.
export function scopeOf(immichState) {
  return immichState?.connected ? { server: immichState.server, accountId: immichState.account.id } : null;
}
export const sameScope = (a, b) => !!a && !!b && a.server === b.server && a.accountId === b.accountId;

// Reasons the photo in the compressor cannot replace its original, before
// asking Immich anything.
export function localBlockers(fileItem, scope) {
  const out = [];
  const src = fileItem.source;
  const e = fileItem.evidence;
  const blob = approvedBlob(fileItem);
  if (!src?.sha1Verified) out.push('The original was not verified against Immich.');
  if (!sameScope(src?.scope, scope)) out.push('It came from another Immich account or server.');
  if (replacementType(fileItem) !== fileItem.type && fileItem.type !== 'image/png') out.push('Only a PNG can be replaced by another format.');
  if (!blob || !e) return [...out, 'The approved file is no longer in memory. Open the photo and approve it again.'];
  if (e.decision !== fileItem.decision || e.candidateSha256 !== blob.sha256) out.push('The file changed after you approved it. Approve it again.');
  const changed = !!blob.metadata?.fields.length;
  if (fileItem.decision === 'accepted_compressed') {
    if (e.scoreStatus !== 'ready' || e.scope !== 'full') out.push('It has no full-resolution score.');
    if (!changed && blob.size >= fileItem.size) out.push('The new file is not smaller than the original.');
  } else if (!blob.metadata) {
    out.push('Its metadata changes were not checked.');
  }
  return out;
}

// The type and name of the file that would go to Immich. Immich tells the type
// of a photo by its extension, so a converted PNG needs the new one.
export const replacementType = fileItem => (fileItem.decision === 'accepted_compressed' ? outputType(fileItem) : fileItem.type);
export const replacementName = (fileItem, name) => (replacementType(fileItem) === fileItem.type ? name : convertedName(name, replacementType(fileItem)));

export function approvedBlob(fileItem) {
  if (fileItem.decision === 'accepted_compressed') return fileItem.compressedBlob;
  if (fileItem.decision === 'accepted_metadata') return fileItem.metadataOnly?.blob ?? null;
  return null;
}

// The photos in the queue the user approved for replacement, and the Immich
// photos left out: kept as they are, or not decided.
export function replacementChoice(files) {
  const fromImmich = files.filter(f => f.source?.kind === 'immich');
  return {
    approved: fromImmich.filter(f => f.decision === 'accepted_compressed' || f.decision === 'accepted_metadata'),
    kept: fromImmich.filter(f => f.decision === 'accepted_original').length,
    undecided: fromImmich.filter(f => f.decision === 'pending').length,
  };
}

// No request that changes Immich has been sent for a photo in these states,
// so its record may be replaced or removed.
const UNCOMMITTED = new Set(['DISCOVERED', 'SOURCE_VERIFIED', 'CANDIDATE_STAGED', 'APPROVED', 'PREFLIGHT_PASSED', 'BLOCKED', 'SKIPPED', 'REJECTED']);
export const isUncommitted = state => UNCOMMITTED.has(state);
// FAILED_SAFE and RESTORED: it ended, nothing is pending, and the record is
// not needed to bring an original back.
export const isRemovable = state => isUncommitted(state) || state === 'FAILED_SAFE' || state === 'RESTORED';

// Reasons in what Immich says about the original now. asset: AssetResponseDto.
export function remoteBlockers(asset, fileItem, accountId) {
  // Only the video tool prepares videos. The photo app leaves them out.
  const video = asset.type === 'VIDEO' && !!fileItem.source.mime?.startsWith('video/');
  const out = summarize(asset, accountId).protection.filter(p => !(video && p.code === 'video')).map(p => `${p.label}.`);
  if (video && asset.visibility === 'hidden') out.push('It is the video of a live photo.');
  if (asset.checksum !== fileItem.source.checksum) out.push('The original changed in Immich after it was downloaded.');
  return out;
}

// The video of a live photo, as the journal keeps it.
export const liveVideoOf = video => ({ id: video.id, checksum: video.checksum, bytes: video.exifInfo?.fileSizeInByte ?? null });

// What Immich shows for the original, to restore and compare later. A value
// the server leaves out is null, and a relationship nobody could read is
// 'unknown', which is not the same as absent. video: the asset of a live
// photo's video. stack: its stack, from findStack().
export function snapshotOf(asset, albums, faces, video = null, stack = null) {
  const x = asset.exifInfo || {};
  const relation = ids => (ids === null ? { status: 'unknown', ids: [] } : { status: ids.length ? 'present' : 'absent', ids: [...ids].sort() });
  return {
    fileName: asset.originalFileName,
    mime: asset.originalMimeType ?? null,
    bytes: x.fileSizeInByte ?? null,
    checksum: asset.checksum,
    fileCreatedAt: asset.fileCreatedAt,
    fileModifiedAt: asset.fileModifiedAt,
    localDateTime: asset.localDateTime ?? null,
    updatedAt: asset.updatedAt ?? null,
    width: asset.width ?? null,
    height: asset.height ?? null,
    visibility: asset.visibility,
    isFavorite: !!asset.isFavorite,
    dateTimeOriginal: x.dateTimeOriginal ?? null,
    timeZone: x.timeZone ?? null,
    latitude: x.latitude ?? null,
    longitude: x.longitude ?? null,
    description: x.description ?? null,
    rating: x.rating ?? null,
    duplicateId: asset.duplicateId ?? null,
    albums: relation(albums.map(a => a.id)),
    tags: relation(Array.isArray(asset.tags) ? asset.tags.map(t => t.id) : null),
    people: relation(faces ? [...new Set(faces.map(f => f.person?.id).filter(Boolean))] : null),
    sharedLinks: relation(null), // read before the upload (A10)
    // Left out for other photos, so their fingerprints stay as they were.
    ...(video ? { liveVideo: liveVideoOf(video) } : {}),
    // Without the other members: they may be replaced at the same time.
    ...(stack ? { stack: { id: stack.id, main: stack.primaryAssetId === asset.id } } : {}),
  };
}

// The same text for the same snapshot, whatever the order of its keys.
export function fingerprintText(value) {
  if (Array.isArray(value)) return `[${value.map(fingerprintText).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${fingerprintText(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

// What Immich values the replacement has to put on the new asset, as text for
// the review page.
export function restoreList(snapshot) {
  const out = [];
  const count = (relation, one, many) => {
    if (relation.status === 'present') out.push(`${relation.ids.length} ${relation.ids.length === 1 ? one : many}`);
    else if (relation.status === 'unknown') out.push(`${many} not known yet`);
  };
  if (snapshot.dateTimeOriginal) out.push('date');
  if (snapshot.latitude !== null && snapshot.longitude !== null) out.push('location');
  if (snapshot.description) out.push('description');
  if (snapshot.rating !== null) out.push('rating');
  if (snapshot.isFavorite) out.push('favorite');
  if (snapshot.visibility === 'archive') out.push('archived');
  if (snapshot.liveVideo) out.push('live photo video');
  if (snapshot.stack) out.push(snapshot.stack.main ? 'stack, as its main photo' : 'stack');
  count(snapshot.albums, 'album', 'albums');
  count(snapshot.tags, 'tag', 'tags');
  count(snapshot.people, 'person', 'people');
  return out;
}

// Shows whether the values of a photo changed. Immich's own background jobs
// can change updatedAt and duplicateId, so those two do not count.
export function fingerprintOf({ updatedAt, duplicateId, ...rest }) {
  return sha256Hex(new Blob([fingerprintText(rest)]));
}

export function manifestTotals(records) {
  const originalBytes = records.reduce((n, r) => n + r.source.bytes, 0);
  const candidateBytes = records.reduce((n, r) => n + r.candidate.bytes, 0);
  return { count: records.length, originalBytes, candidateBytes, savedBytes: originalBytes - candidateBytes };
}
