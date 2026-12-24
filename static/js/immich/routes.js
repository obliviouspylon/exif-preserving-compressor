// The Immich API routes this app calls, relative to Immich's /api. The browser
// client and the photo server's pass-through both read this list, so the
// server forwards nothing the client would not send.
// tests/unit/immich-client.test.js checks each one against the pinned v4.0.0
// document. The last eleven change Immich. `uploadCheck` only asks whether a
// file with the same checksum is already there.
export const ROUTES = Object.freeze({
  ping: ['GET', '/server/ping'],
  version: ['GET', '/server/version'],
  about: ['GET', '/server/about'],
  features: ['GET', '/server/features'],
  config: ['GET', '/server/config'],
  me: ['GET', '/users/me'],
  keyMe: ['GET', '/api-keys/me'],
  search: ['POST', '/search/metadata'],
  asset: ['GET', '/assets/{id}'],
  thumbnail: ['GET', '/assets/{id}/thumbnail'],
  original: ['GET', '/assets/{id}/original'],
  albums: ['GET', '/albums'],
  album: ['GET', '/albums/{id}'],
  tags: ['GET', '/tags'],
  faces: ['GET', '/faces'],
  activities: ['GET', '/activities'],
  sharedLinks: ['GET', '/shared-links'],
  metadata: ['GET', '/assets/{id}/metadata'],
  stacks: ['GET', '/stacks'],
  stack: ['GET', '/stacks/{id}'],
  uploadCheck: ['POST', '/assets/bulk-upload-check'],
  upload: ['POST', '/assets'],
  copyAsset: ['PUT', '/assets/copy'],
  updateAsset: ['PATCH', '/assets/{id}'],
  tagAssets: ['PUT', '/tags/assets'],
  updateAlbum: ['PATCH', '/albums/{id}'],
  updateStack: ['PATCH', '/stacks/{id}'],
  assignFace: ['PUT', '/faces/{id}'],
  addFace: ['POST', '/faces'],
  setMetadata: ['PUT', '/assets/{id}/metadata'],
  trashAsset: ['DELETE', '/assets'],
  restoreAsset: ['POST', '/trash/restore/assets'],
});

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const MATCHERS = Object.entries(ROUTES).map(([name, [method, template]]) => ({
  name,
  method,
  regex: new RegExp(`^${template.replace(/\{\w+\}/g, UUID_SOURCE)}$`),
}));

// The route name for a method and path, or null when the path is not on the
// list. Path parameters must be UUIDs.
export function matchRoute(method, path) {
  const m = MATCHERS.find(r => r.method === method && r.regex.test(path));
  return m ? m.name : null;
}
