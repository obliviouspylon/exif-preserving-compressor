// The first step of the connection test: can this page reach the Immich API
// at all? It calls GET /server/ping, which needs no key, so a key is never
// sent to a server that has not yet proved to be Immich.
//
// When fetch fails, the browser gives a bare TypeError for a CORS refusal, a
// redirect, a CSP block, a refused local network request, a TLS error and a
// server that is down alike. The steps below tell the cases apart where the
// browser allows it:
// 1. A securitypolicyviolation event for that origin means the CSP blocked it.
// 2. For a same-origin server, a second request with redirect: 'manual' that
//    comes back as an opaque redirect means a redirect.
// 3. For another origin, a no-cors request that comes back opaque means the
//    server answered, so CORS refused the first request. Browsers refuse a
//    cross-origin no-cors request with redirect: 'manual', so a cross-origin
//    redirect cannot be told apart from a CORS refusal.
// 4. A "denied" local-network-access permission means the browser blocked a
//    private-network address (Chrome 142 and later).
// 5. Anything else is a network failure.
import { parseServerUrl } from './server-url.js';
import { connectionError, kindForStatus } from './connection-errors.js';

const TIMEOUT_MS = 10_000;

// Every API call uses these options: no cookies, so in deployment mode B the
// Immich login cookie never stands in for the API key; no redirects; no cache.
export const API_FETCH_OPTIONS = Object.freeze({ credentials: 'omit', redirect: 'error', cache: 'no-store', mode: 'cors' });

function browserDeps() {
  return {
    fetch: (...args) => globalThis.fetch(...args),
    page: { protocol: location.protocol, origin: location.origin },
    permissions: navigator.permissions,
    watchViolations(origin) {
      const seen = [];
      const listener = e => {
        try {
          if (new URL(e.blockedURI).origin === origin) seen.push(e.violatedDirective);
        } catch {
          // blockedURI may be a keyword such as "inline".
        }
      };
      document.addEventListener('securitypolicyviolation', listener);
      return {
        // The event can arrive after fetch has already rejected.
        async blocked() {
          await new Promise(r => setTimeout(r, 50));
          return seen.length > 0;
        },
        stop: () => document.removeEventListener('securitypolicyviolation', listener),
      };
    },
  };
}

async function localNetworkDenied(permissions) {
  if (!permissions?.query) return false;
  try {
    const status = await permissions.query({ name: 'local-network-access' });
    return status.state === 'denied';
  } catch {
    // Browsers without this permission throw a TypeError.
    return false;
  }
}

async function diagnose(url, sameOrigin, deps) {
  try {
    const probe = await deps.fetch(url, sameOrigin
      ? { mode: 'same-origin', credentials: 'omit', redirect: 'manual', cache: 'no-store' }
      : { mode: 'no-cors', credentials: 'omit', redirect: 'follow', cache: 'no-store' });
    if (probe.type === 'opaqueredirect') return 'redirect';
    // A same-origin request that succeeds was not refused by CORS.
    return sameOrigin ? 'network' : 'cors';
  } catch {
    if (await localNetworkDenied(deps.permissions)) return 'local-network-denied';
    return 'network';
  }
}

// Returns { ok: true, server } or a connectionError(kind) object.
export async function checkReachability(input, overrides = {}) {
  // Tests pass every dependency; the page uses the browser's own.
  const deps = 'fetch' in overrides ? overrides : { ...browserDeps(), ...overrides };
  const server = parseServerUrl(input, deps.page);
  if (!server.ok) return connectionError(server.kind, { message: server.message });

  const url = `${server.apiBase}/server/ping`;
  const watch = deps.watchViolations ? deps.watchViolations(server.origin) : null;
  let res;
  try {
    res = await deps.fetch(url, { ...API_FETCH_OPTIONS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    if (err?.name === 'TimeoutError') return connectionError('timeout', { server });
    if (watch && await watch.blocked()) return connectionError('csp-blocked', { server });
    return connectionError(await diagnose(url, server.sameOrigin, deps), { server });
  } finally {
    watch?.stop();
  }

  const kind = kindForStatus(res.status);
  if (kind) return connectionError(kind, { server, status: res.status });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON, so not Immich.
  }
  if (body?.res !== 'pong') return connectionError('not-immich', { server });
  return { ok: true, server };
}
