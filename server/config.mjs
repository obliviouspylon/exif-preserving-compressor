// Reads the photo server's settings from environment variables (spec, Phase 3
// §4.1). Pure, so the unit tests pass their own environment.

// Normalises IMMICH_URL. HTTP is allowed: the server makes the call, so the
// browser's mixed-content and secure-context rules do not apply to it.
export function parseImmichUrl(text) {
  const value = String(text ?? '').trim();
  if (!value) return { ok: false, message: 'IMMICH_URL is not set, so the Immich library is off.' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: 'IMMICH_URL is not a valid address. Use the form http://immich-server:2283.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, message: 'IMMICH_URL must start with http:// or https://.' };
  if (url.username || url.password) return { ok: false, message: 'IMMICH_URL must not contain a user name or password.' };
  if (url.search || url.hash) return { ok: false, message: 'IMMICH_URL must not contain ? or #.' };
  let path = url.pathname.replace(/\/+$/, '');
  if (/\/api$/i.test(path)) path = path.slice(0, -4);
  return { ok: true, origin: url.origin, apiBase: `${url.origin}${path}/api`, display: `${url.origin}${path}` };
}

export function readConfig(env = process.env, argv = []) {
  const port = Number(argv[0] || env.PORT || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a port number, not ${env.PORT}`);
  const videoPort = Number(env.VIDEO_PORT || 8081);
  if (!Number.isInteger(videoPort) || videoPort < 1 || videoPort > 65535) throw new Error(`VIDEO_PORT must be a port number, not ${env.VIDEO_PORT}`);
  return {
    port,
    // Where the video tool listens on its own computer.
    videoPort,
    host: env.HOST || '127.0.0.1',
    immich: parseImmichUrl(env.IMMICH_URL),
    exiftool: {
      dir: env.EXIFTOOL_DIR || null,
      path: env.EXIFTOOL_PATH || null,
    },
  };
}
