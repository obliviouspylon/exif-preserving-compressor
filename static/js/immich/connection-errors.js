// Connection error kinds and their messages. The connection form shows the
// message and, for kinds with `deployment: true`, a link to the deployment
// modes (docs/phase3/deployment.md).
export const CONNECTION_ERRORS = {
  'invalid-url': { title: 'Address not valid', deployment: false },
  insecure: { title: 'HTTPS required', deployment: false },
  'mixed-content': {
    title: 'Blocked: HTTPS page, HTTP server', deployment: true,
    message: 'This page uses HTTPS, so the browser blocks calls to an HTTP server. Serve Immich over HTTPS, or serve this app from the same address as Immich (deployment mode B).',
  },
  'csp-blocked': {
    title: 'Blocked by the page security policy', deployment: true,
    message: "This page's Content Security Policy does not allow calls to that server. In deployment mode B, enter the address this page is served from.",
  },
  cors: {
    title: 'Blocked by CORS', deployment: true,
    message: "The server answered, but its CORS headers do not allow this page's origin. A redirect to another address, such as a login page, looks the same to the browser. Serve this app from the same address as Immich (mode B), or add the mode C headers to the proxy in front of Immich.",
  },
  redirect: {
    title: 'The server redirected the request', deployment: false,
    message: 'The server sent the request to a different address. The app does not follow redirects. Enter the final address, including https:// and any path.',
  },
  'local-network-denied': {
    title: 'Local network access denied', deployment: true,
    message: "The browser blocked this page from reaching a server on your local network. Allow local network access for this site in the browser's site settings, then test again.",
  },
  network: {
    title: 'Server not reachable', deployment: false,
    message: 'The server could not be reached. Check the address, that the server is running, and that its TLS certificate is valid. The browser does not say which of these failed.',
  },
  timeout: {
    title: 'No answer', deployment: false,
    message: 'The server did not answer within 10 seconds.',
  },
  'not-immich': {
    title: 'Not an Immich server', deployment: false,
    message: 'Something answered at that address, but not the Immich API. Check the address and any path, such as /immich.',
  },
  unavailable: {
    title: 'Server unavailable', deployment: false,
    message: 'The server answered with an error. Immich or the proxy in front of it may be starting or down. Try again later.',
  },
  auth: {
    title: 'API key not accepted', deployment: false,
    message: 'Immich did not accept the API key. Check it, or create a new one in Immich under Account settings, API keys.',
  },
  'session-cookie': {
    title: 'Login session used instead of the key', deployment: true,
    message: 'Immich did not use the API key for this request. This browser probably sent your Immich login cookie, and a login session has every permission. The app refuses to connect this way. Log out of the Immich web app in this browser, or use another browser, then connect again.',
  },
  'unsupported-version': {
    title: 'Immich version not supported', deployment: false,
    message: 'This app needs Immich 4.0.0 or later. Update Immich, then connect again.',
  },
  forbidden: {
    title: 'Permission missing', deployment: false,
    message: 'The API key lacks a permission this action needs.',
  },
};

// Maps an HTTP status from the Immich API to an error kind, or null for 2xx.
export function kindForStatus(status) {
  if (status >= 200 && status < 300) return null;
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404 || status === 405) return 'not-immich';
  if (status >= 300 && status < 400) return 'redirect';
  return 'unavailable';
}

export function connectionError(kind, extra = {}) {
  const info = CONNECTION_ERRORS[kind];
  if (!info) throw new Error(`Unknown connection error kind ${kind}`);
  return { ok: false, kind, title: info.title, message: extra.message || info.message, deployment: info.deployment, ...extra };
}
