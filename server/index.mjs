// The photo server (spec, Phase 3 §4.1): serves static/, answers
// /api/status, and passes Immich API calls through to IMMICH_URL. Node
// built-in modules only, so a stock Node image runs it with no build step.
//
//   IMMICH_URL=http://immich-server:2283 node server/index.mjs [port]
//
// Without IMMICH_URL it still serves the app, and the page says the Immich
// library is off. At start-up it checks the ExifTool the user installed
// (exiftool.mjs); without one, metadata editing is off and the rest works.
// With it, /api/metadata/read and /write run ExifTool (metadata-routes.mjs).
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { readConfig } from './config.mjs';
import { serveStatic, SECURITY_HEADERS } from './static-files.mjs';
import { proxyImmich, PREFIX } from './immich-proxy.mjs';
import { checkExifTool, findLocalExifTool, resolveExifTool } from './exiftool.mjs';
import { createMetadataEngine } from './metadata.mjs';
import { videoRunning } from './video-status.mjs';
import { handleMetadata, METADATA_PREFIX } from './metadata-routes.mjs';

export const APP_ID = 'exif-preserving-compressor';
export const API_VERSION = 1;

export const EXIFTOOL_UNCHECKED = { available: false, version: null, tested: false, outdated: false, source: null, message: 'ExifTool has not been checked.' };

export function statusBody(config, exiftool = EXIFTOOL_UNCHECKED) {
  return {
    app: APP_ID,
    api: API_VERSION,
    immich: config.immich.ok
      ? { configured: true, url: config.immich.display }
      : { configured: false, message: config.immich.message },
    exiftool,
  };
}

export function createPhotoServer(config, { fetchImpl, exiftool, metadataEngine = null } = {}) {
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/api/status') {
        if (req.method !== 'GET') return void res.writeHead(405, { Allow: 'GET', ...SECURITY_HEADERS }).end();
        const text = JSON.stringify(statusBody(config, exiftool));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
        return void res.end(text);
      }
      if (path === '/api/video-status' && req.method === 'GET') {
        const text = JSON.stringify({ running: await videoRunning(config.videoPort), port: config.videoPort });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
        return void res.end(text);
      }
      if (path === PREFIX || path.startsWith(`${PREFIX}/`)) return await proxyImmich(req, res, config.immich, { fetchImpl });
      if (path.startsWith(`${METADATA_PREFIX}/`)) return await handleMetadata(req, res, path, { engine: metadataEngine, exiftool });
      if (path === '/api' || path.startsWith('/api/')) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        return void res.end(JSON.stringify({ kind: 'not-found', message: 'No such route.' }));
      }
      await serveStatic(req, res);
    } catch (err) {
      // Never log the request: its headers hold the user's API key.
      console.error(`Photo server error: ${err?.message || err}`);
      if (!res.headersSent) res.writeHead(500, SECURITY_HEADERS);
      res.end();
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const config = readConfig(process.env, process.argv.slice(2));
  config.exiftool.local = findLocalExifTool();
  const exiftool = await checkExifTool(config.exiftool);
  const metadataEngine = exiftool.available ? createMetadataEngine(resolveExifTool(config.exiftool)) : null;
  const server = createPhotoServer(config, { exiftool, metadataEngine });
  server.listen(config.port, config.host, () => {
    console.log(`Photo server at http://${config.host}:${server.address().port}/`);
    console.log(config.immich.ok ? `Immich: ${config.immich.display}` : config.immich.message);
    console.log(exiftool.available ? `ExifTool ${exiftool.version} (${exiftool.source})${exiftool.message ? `. ${exiftool.message}` : ''}` : exiftool.message);
  });
  // Started by scripts/start.mjs: stop when that program ends.
  if (process.send) process.once('disconnect', () => process.exit(0));
}
