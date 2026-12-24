// What a replacement needs beyond browsing, by Immich permission name (v4.0.0
// document), and which of those each step needs.
export const REPLACE_PERMISSIONS = Object.freeze({
  'asset.upload': 'Upload the new photo',
  'asset.copy': 'Copy albums, favorite and shared links',
  'asset.update': 'Copy date, location, description and rating, and note the original\'s checksum',
  'asset.delete': 'Move the original to the trash and restore it',
  'tag.read': 'Read tags',
  'tag.asset': 'Copy tags',
  'album.update': 'Keep album covers',
  'face.read': 'Read the people on a photo',
  'face.update': 'Copy people to the faces Immich found',
  'face.create': 'Copy faces Immich did not find',
  'sharedLink.read': 'Check shared links',
});
// Only for photos in a stack. Without them those photos are left out.
export const STACK_PERMISSIONS = Object.freeze({
  'stack.read': 'Find the stack of a photo',
  'stack.update': 'Make the new photo the main photo of its stack',
});
// Only for photos in a shared album, in the same way.
export const SHARED_ALBUM_PERMISSIONS = Object.freeze({
  'activity.read': 'Look for comments and likes in shared albums',
});
export const UPLOAD_PERMISSIONS = Object.freeze(['asset.upload', 'face.read']);
// Copying the Immich values to the new asset and reading them back.
export const COPY_PERMISSIONS = Object.freeze(['asset.copy', 'asset.update', 'tag.asset', 'album.update', 'sharedLink.read', 'face.read', 'face.update', 'face.create']);
// Moving originals to the trash, and noting their checksum on the new asset.
// The rest of COPY_PERMISSIONS is only needed to repair something, and a photo
// gets this far only with them.
export const TRASH_PERMISSIONS = Object.freeze(['asset.delete', 'asset.update', 'face.read', 'sharedLink.read']);

export function missingPermissions(permissions = [], needed = Object.keys(REPLACE_PERMISSIONS)) {
  return permissions.includes('all') ? [] : needed.filter(p => !permissions.includes(p));
}
