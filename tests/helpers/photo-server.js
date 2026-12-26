// Starts the photo server (server/index.mjs) on a free port in front of an
// Immich server, usually the mock. apiBase is the pass-through address the
// browser client uses. exiftoolDir: a folder with ExifTool, for the metadata
// routes.
import { createPhotoServer } from '../../server/index.mjs';
import { readConfig } from '../../server/config.mjs';
import { checkExifTool, resolveExifTool } from '../../server/exiftool.mjs';
import { createMetadataEngine } from '../../server/metadata.mjs';

export async function startPhotoServer(immichOrigin, { exiftoolDir, ...options } = {}) {
  if (exiftoolDir) {
    const tool = resolveExifTool({ path: exiftoolDir });
    options = { ...options, exiftool: await checkExifTool({}, { tool }), metadataEngine: createMetadataEngine(tool) };
  }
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
