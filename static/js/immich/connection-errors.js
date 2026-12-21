// Connection error kinds and their messages. The connection form shows the
// message and, for kinds with `setup: true`, a link to the photo server's
// setup guide (docs/phase3/deployment.md).
export const CONNECTION_ERRORS = {
  'no-server': {
    title: 'Photo server not answering', setup: true,
    message: 'The photo server that serves this page did not answer. It may have stopped. Reload the page once it runs again.',
  },
  'not-configured': {
    title: 'No Immich server set', setup: true,
    message: 'The photo server has no IMMICH_URL, so it cannot reach Immich. Whoever runs the server must set it.',
  },
  network: {
    title: 'Immich not reachable', setup: true,
    message: 'The photo server could not reach Immich at its configured address. Immich may be down, or IMMICH_URL may be wrong.',
  },
  timeout: {
    title: 'No answer', setup: false,
    message: 'Immich did not answer in time.',
  },
  tls: {
    title: 'Certificate refused', setup: true,
    message: "The photo server refused Immich's HTTPS certificate. Check the certificate, or use Immich's internal HTTP address in IMMICH_URL.",
  },
  redirect: {
    title: 'Immich redirected the request', setup: true,
    message: 'Immich answered with a redirect, and the photo server does not follow redirects. Check IMMICH_URL, including any path.',
  },
  'not-immich': {
    title: 'Not an Immich server', setup: true,
    message: 'Something answered at the configured address, but not the Immich API. Check IMMICH_URL and any path, such as /immich.',
  },
  unavailable: {
    title: 'Server unavailable', setup: false,
    message: 'Immich answered with an error. It may be starting or down. Try again later.',
  },
  auth: {
    title: 'API key not accepted', setup: false,
    message: 'Immich did not accept the API key. Check it, or create a new one in Immich under Account settings, API keys.',
  },
  'session-cookie': {
    title: 'Login session used instead of the key', setup: false,
    message: 'Immich did not use the API key for this request, so something else authenticated it. The app refuses to connect this way. Check the proxy in front of Immich.',
  },
  'unsupported-version': {
    title: 'Immich version not supported', setup: false,
    message: 'This app needs Immich 4.0.0 or later. Update Immich, then connect again.',
  },
  forbidden: {
    title: 'Permission missing', setup: false,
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
  return { ok: false, kind, title: info.title, message: extra.message || info.message, setup: info.setup, ...extra };
}
