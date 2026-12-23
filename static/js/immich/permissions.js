// What a replacement needs beyond browsing, by Immich permission name (v4.0.0
// document), and which of those the upload alone needs.
export const REPLACE_PERMISSIONS = Object.freeze({
  'asset.upload': 'Upload the new photo',
  'asset.copy': 'Copy albums, favorite and shared links',
  'asset.update': 'Restore date, location, description and rating',
  'asset.delete': 'Move the original to the trash',
  'tag.read': 'Read tags',
  'tag.asset': 'Copy tags',
  'albumAsset.create': 'Add the new photo to an album',
  'album.update': 'Keep album covers',
  'face.read': 'Find faces marked by hand',
  'sharedLink.read': 'Check shared links',
});
export const UPLOAD_PERMISSIONS = Object.freeze(['asset.upload', 'face.read']);

export function missingPermissions(permissions = [], needed = Object.keys(REPLACE_PERMISSIONS)) {
  return permissions.includes('all') ? [] : needed.filter(p => !permissions.includes(p));
}
