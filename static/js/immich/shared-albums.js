// Shared albums (A13). The copy request adds the new photo to every album of
// the original, also albums of other people. Comments and likes belong to the
// original and cannot be moved, so a photo with any of them is left out. How
// Immich v4.0.0 handles them is in docs/phase3/a13-shared-albums.md.
import { SHARED_ALBUM_PERMISSIONS, missingPermissions } from './permissions.js';

export const isShared = album => !!album.shared || (album.albumUsers ?? []).length > 1;

// Why the photo has to stay in its shared albums, or null. albums: the ones
// that hold it.
export async function sharedAlbumProblem(client, albums, assetId, { signal } = {}) {
  const shared = albums.filter(isShared);
  if (!shared.length) return null;
  const { permissions, account } = client.state();
  const missing = missingPermissions(permissions, Object.keys(SHARED_ALBUM_PERMISSIONS));
  if (missing.length) return `It is in a shared album. To look for comments and likes, the API key also needs: ${missing.join(', ')}.`;
  // Only the owner and editors of an album may choose its cover.
  const viewer = shared.some(al => al.albumThumbnailAssetId === assetId && al.albumUsers?.find(u => u.user.id === account.id)?.role === 'viewer');
  if (viewer) return 'It is the cover of a shared album that you may only view, so the new photo could not become the cover.';
  const found = await Promise.all(shared.map(al => client.activities(al.id, assetId, { signal })));
  return found.some(list => list.length) ? 'It has comments or likes in a shared album. Immich cannot move them to the new photo.' : null;
}
