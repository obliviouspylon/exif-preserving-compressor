// Starts the photo server (server/index.mjs) on a free port in front of an
// Immich server, usually the mock. apiBase is the pass-through address the
// browser client uses.
import { createPhotoServer } from '../../server/index.mjs';
import { readConfig } from '../../server/config.mjs';

export async function startPhotoServer(immichOrigin, options) {
  const server = createPhotoServer(readConfig(immichOrigin ? { IMMICH_URL: immichOrigin } : {}), options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    apiBase: `${origin}/api/immich`,
    close: () => new Promise(r => {
      server.closeAllConnections();
      server.close(r);
    }),
  };
}
