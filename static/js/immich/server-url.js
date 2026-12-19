// Parses the Immich server address the user types. Pure functions with no DOM
// access, so Node unit tests can import them.
//
// The address may carry a deployment path (https://example.com/immich) and may
// end in /api or a slash. The result's apiBase never repeats /api.

// Browsers treat these hosts as secure even over HTTP.
export function isLocalHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
}

function failure(kind, message) {
  return { ok: false, kind, message };
}

// input: what the user typed. page: the page's own location, or its protocol
// and origin, used to spot mixed content.
export function parseServerUrl(input, page = { protocol: 'https:', origin: '' }) {
  const text = String(input ?? '').trim();
  if (!text) return failure('invalid-url', 'Enter the address of your Immich server, for example https://photos.example.com.');

  // An address typed without a scheme gets https.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return failure('invalid-url', 'That is not a valid web address. Use the form https://photos.example.com.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return failure('invalid-url', 'The address must start with https://.');
  }
  if (url.username || url.password) {
    return failure('invalid-url', 'Remove the user name and password from the address. The API key goes in its own field.');
  }
  if (url.search || url.hash) {
    return failure('invalid-url', 'Remove the part of the address that starts with ? or #.');
  }

  const local = isLocalHost(url.hostname);
  if (url.protocol === 'http:' && !local) {
    if (page.protocol === 'https:') {
      return failure('mixed-content', 'This page uses HTTPS, so the browser blocks calls to an HTTP server. Serve Immich over HTTPS, or serve this app from the same address as Immich (deployment mode B).');
    }
    return failure('insecure', 'Immich must use HTTPS. Only a server on this computer (localhost) may use HTTP.');
  }

  let path = url.pathname.replace(/\/+$/, '');
  if (/\/api$/i.test(path)) path = path.slice(0, -4);
  const apiBase = `${url.origin}${path}/api`;
  return {
    ok: true,
    origin: url.origin,
    basePath: path,
    apiBase,
    // What the connection form shows after normalising.
    display: `${url.origin}${path}`,
    sameOrigin: url.origin === page.origin,
  };
}
