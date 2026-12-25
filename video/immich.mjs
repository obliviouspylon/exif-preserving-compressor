// Sign-in to Immich for the video page (spec, Phase 5 section 5.4). It only
// reads from Immich.
//
// - Each sign-in gets its own session and its own client. The API key is held
//   only by that client, in memory. It is never written to a file or a log and
//   never sent back to the page.
// - Signing out, 30 minutes without use, or a restart of the server drops the
//   key and stops its requests.
// - Requests go only to IMMICH_URL and to the routes of the shared client.
import { randomBytes } from 'node:crypto';
import { errorKind } from '../server/immich-proxy.mjs';
import { createImmichClient, ImmichRequestError } from '../static/js/immich/client.js';
import { buildSearch, protectionReasons } from '../static/js/immich/gallery-model.js';
import { isVideo } from './files.mjs';

const IDLE_MS = 30 * 60_000;
const COOKIE = 'video_session';
const MAX_FAILED = 10;
const FAILED_MS = 5 * 60_000;
const PAGE_SIZE = 60;

const MESSAGES = {
  network: 'The video tool could not reach Immich at its configured address. Immich may be down, or IMMICH_URL may be wrong.',
  timeout: 'Immich did not answer in time.',
  tls: "The video tool refused Immich's HTTPS certificate. Check the certificate, or use Immich's internal HTTP address in IMMICH_URL.",
  redirect: 'Immich answered with a redirect, which the video tool does not follow. Check IMMICH_URL, including any path.',
  'not-immich': 'Something answered at the configured address, but not Immich. Check IMMICH_URL and any path.',
};

export class SignInError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

// The shared client expects the photo server in front of Immich. This gives it
// the same answers when Immich cannot be reached.
export function directFetch(fetchImpl = fetch) {
  const failure = kind => new Response(JSON.stringify({ kind, message: MESSAGES[kind] }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  return async (url, { mode, credentials, cache, ...options }) => {
    let res;
    try {
      res = await fetchImpl(url, { ...options, redirect: 'manual' });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      return failure(errorKind(err));
    }
    if (res.status < 300 || res.status >= 400) return res;
    res.body?.cancel().catch(() => {});
    return failure('redirect');
  };
}

const cookieOf = header => new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(header || '')?.[1];
export const sessionCookie = id => `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`;
export const NO_COOKIE = `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

// Why a video cannot be compressed from Immich, or null.
export function videoReason(asset, userId) {
  if (asset.type !== 'VIDEO') return 'Not a video';
  const reason = protectionReasons(asset, userId).find(r => r.code !== 'video');
  if (reason) return reason.label;
  if (asset.visibility === 'hidden') return 'Part of a live photo';
  if (!isVideo(asset.originalFileName || '')) return 'Only MP4 and MOV files are compressed';
  if (!asset.checksum || !Number.isInteger(asset.exifInfo?.fileSizeInByte)) return 'Immich has not finished reading this file';
  return null;
}

export class Sessions {
  // immich: the parsed IMMICH_URL (server/config.mjs). isBusy(userId) says
  // whether that user's videos are still being worked on. onChange runs when
  // someone signs in or out.
  constructor({ immich, fetchImpl, now = Date.now, isBusy = () => false, onChange = () => {} }) {
    Object.assign(this, { immich, now, isBusy, onChange, fetch: directFetch(fetchImpl), sessions: new Map(), failed: [] });
    this.timer = setInterval(() => this.expire(), 60_000);
    this.timer.unref();
  }

  // Returns the new session's ID. The old one of this browser ends.
  async signIn(key, oldCookie) {
    if (!this.immich.ok) throw new SignInError(this.immich.message, 409);
    this.failed = this.failed.filter(t => t > this.now() - FAILED_MS);
    if (this.failed.length >= MAX_FAILED) throw new SignInError('Too many failed attempts. Wait five minutes and try again.', 429);
    const attempt = this.now();
    // Counted before the answer, so attempts at the same time count too.
    this.failed.push(attempt);
    const client = createImmichClient({ fetchImpl: this.fetch, apiBase: this.immich.apiBase });
    const result = await client.connect(typeof key === 'string' ? key : '', { immichUrl: this.immich.display });
    if (!result.ok && result.kind !== 'auth') this.failed.splice(this.failed.indexOf(attempt), 1);
    if (!result.ok) throw new SignInError(MESSAGES[result.kind] && result.kind !== 'timeout' ? MESSAGES[result.kind] : result.message);
    this.failed.splice(this.failed.indexOf(attempt), 1);
    this.signOut(oldCookie);
    const id = randomBytes(32).toString('hex');
    this.sessions.set(id, { id, client, userId: result.account.id, name: result.account.name || result.account.email, version: result.version, warnings: result.warnings, used: this.now() });
    this.onChange();
    return id;
  }

  // The session of a request, or null. `used` is false for the page's own
  // polling, which must not keep a session alive.
  get(cookieHeader, used = true) {
    this.expire();
    const session = this.sessions.get(cookieOf(cookieHeader)) ?? null;
    if (session && used) session.used = this.now();
    return session;
  }

  end(session) {
    if (!this.sessions.delete(session.id)) return;
    session.client.disconnect();
    this.onChange();
  }

  signOut(cookieHeader) {
    const session = this.sessions.get(cookieOf(cookieHeader));
    if (session) this.end(session);
  }

  expire() {
    for (const session of [...this.sessions.values()]) {
      if (this.isBusy(session.userId)) session.used = this.now();
      else if (session.used < this.now() - IDLE_MS) this.end(session);
    }
  }

  // A session of this user, or null.
  of(userId) {
    return [...this.sessions.values()].find(s => s.userId === userId) ?? null;
  }

  useOf(userId, action) {
    const session = this.of(userId);
    if (!session) throw new SignInError('Sign in to Immich first.');
    return this.use(session, action);
  }

  // Runs a request for a session. A key that Immich no longer takes ends it.
  async use(session, action) {
    try {
      return await action(session.client);
    } catch (e) {
      if (e instanceof ImmichRequestError && e.kind === 'auth') {
        this.end(session);
        throw new SignInError('Immich no longer accepts the API key. Sign in again.');
      }
      if (e?.name === 'AbortError') throw new SignInError('Sign in to Immich first.');
      if (e instanceof ImmichRequestError) throw new SignInError(e.message, 502);
      throw e;
    }
  }

  // One page of the user's videos.
  async videos(session, { sort, cursor, minMB, takenFrom, takenTo }) {
    const date = text => (/^\d{4}-\d\d-\d\d$/.test(text || '') ? text : '');
    const body = { ...buildSearch({ media: 'VIDEO', minMB: minMB ?? '', takenFrom: date(takenFrom), takenTo: date(takenTo) }, sort, cursor || null), size: PAGE_SIZE };
    const page = await this.use(session, client => client.search(body));
    return {
      next: page.nextCursor ?? null,
      videos: page.items.map(a => ({
        id: a.id,
        name: a.originalFileName,
        size: a.exifInfo?.fileSizeInByte ?? null,
        width: a.width ?? null,
        height: a.height ?? null,
        seconds: Number.isFinite(a.duration) ? a.duration / 1000 : null,
        taken: a.localDateTime ?? null,
        reason: videoReason(a, session.userId),
      })),
    };
  }

  close() {
    clearInterval(this.timer);
    for (const session of [...this.sessions.values()]) this.end(session);
  }
}
