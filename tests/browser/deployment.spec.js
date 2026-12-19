// A01b: deployment modes, the security policy and connection error detection,
// in real browsers against the mock Immich server.
//
// Servers (playwright.config.js):
// - http://127.0.0.1:4173/ serves static/ alone, as in mode A. Its only policy
//   is the meta tag in index.html.
// - http://127.0.0.1:4174/ is the mock Immich API. It serves the app under
//   /compressor/ with the mode B header policy, as the proxy would (mode B).
//   It sends CORS headers to http://localhost:4173 only (mode C).
import { test, expect } from '@playwright/test';

const APP = 'http://127.0.0.1:4173/';
const APP_LOCALHOST = 'http://localhost:4173/';
const MOCK = 'http://127.0.0.1:4174';
const MODE_B = `${MOCK}/compressor/`;

// Runs checkReachability in the page. The script is a string so that
// Playwright keeps import() as written (see optimizer.spec.js).
async function reach(page, input) {
  return page.evaluate(`(async () => {
    const m = await import(new URL('js/immich/reachability.js', location.href).href);
    const r = await m.checkReachability(${JSON.stringify(input)});
    return { ok: r.ok, kind: r.kind ?? null, apiBase: r.server?.apiBase ?? null };
  })()`);
}

async function injectInlineScript(page) {
  return page.evaluate(() => new Promise(resolve => {
    window.__inlineRan = false;
    document.addEventListener('securitypolicyviolation', e => resolve({ ran: window.__inlineRan, directive: e.effectiveDirective }), { once: true });
    const s = document.createElement('script');
    s.textContent = 'window.__inlineRan = true';
    document.body.appendChild(s);
    setTimeout(() => resolve({ ran: window.__inlineRan, directive: null }), 2000);
  }));
}

test('mode A: the meta policy blocks an injected inline script', async ({ page }) => {
  await page.goto(APP);
  const r = await injectInlineScript(page);
  expect(r.ran).toBe(false);
  expect(r.directive).toMatch(/script-src/);
});

test('mode B: the app loads under /compressor/ with the header policy and no policy errors', async ({ page }) => {
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  const res = await page.goto(MODE_B);
  expect(res.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(res.headers()['content-security-policy']).toContain("connect-src 'self';");
  await expect(page.locator('#dropzone')).toBeVisible();
  await page.locator('#sample-btn').click();
  await expect(page.locator('#queue-list > *')).toHaveCount(1);
  // Playwright's WebKit build has no OffscreenCanvas in workers and logs a
  // thumbnail error for that (see helpers/browser.js); only policy errors count.
  expect(errors.filter(e => /security policy|refused|blocked/i.test(e))).toEqual([]);
});

test('mode B: the header policy blocks an injected inline script', async ({ page }) => {
  await page.goto(MODE_B);
  const r = await injectInlineScript(page);
  expect(r.ran).toBe(false);
});

// Chromium and Firefox honour credentials: 'omit'. Playwright's Windows WebKit
// build sends same-origin cookies anyway. Whether Safari does is not known; the
// connection test in A02 must detect it with GET /api-keys/me. This test
// records each browser's behaviour so a change is noticed.
test('mode B: the same-origin server is reachable; the login cookie is omitted except in Windows WebKit', async ({ page, request, browserName }) => {
  await page.goto(MODE_B);
  const userAgent = await page.evaluate(() => navigator.userAgent);
  await page.evaluate(() => { document.cookie = 'immich_access_token=test-session-token; path=/'; });
  const started = Date.now();
  const r = await reach(page, MOCK);
  expect(r).toEqual({ ok: true, kind: null, apiBase: `${MOCK}/api` });
  const log = await (await request.get(`${MOCK}/__mock/log`)).json();
  const pings = log.requests.filter(q => q.route === 'GET /server/ping' && q.userAgent === userAgent && q.time >= started);
  // Other tests in the same browser may ping in parallel. Browser contexts are
  // isolated, so only this test's context holds the cookie.
  expect(pings.length).toBeGreaterThan(0);
  if (browserName === 'webkit' && process.platform === 'win32') expect(pings.some(q => q.cookie)).toBe(true);
  else expect(pings.some(q => q.cookie)).toBe(false);
  expect(log.writes).toEqual([]);
});

test('mode B: the header policy blocks any other server', async ({ page }) => {
  await page.goto(MODE_B);
  expect((await reach(page, 'http://127.0.0.1:4173')).kind).toBe('csp-blocked');
});

test('mode C: the allowed origin reaches the API through CORS', async ({ page }) => {
  await page.goto(APP_LOCALHOST);
  expect((await reach(page, MOCK)).ok).toBe(true);
});

test('an origin without CORS headers is reported as a CORS refusal', async ({ page }) => {
  await page.goto(APP);
  expect((await reach(page, MOCK)).kind).toBe('cors');
});

test('a closed port is reported as not reachable', async ({ page }) => {
  await page.goto(APP);
  expect((await reach(page, 'http://127.0.0.1:4179')).kind).toBe('network');
});

test('a server that is not Immich, a redirect and a server error are told apart', async ({ page }) => {
  await page.goto(MODE_B);
  expect((await reach(page, `${MOCK}/compressor`)).kind).toBe('not-immich');
  expect((await reach(page, `${MOCK}/__fault/302`)).kind).toBe('redirect');
  expect((await reach(page, `${MOCK}/__fault/503`)).kind).toBe('unavailable');
  expect((await reach(page, `${MOCK}/__fault/502`)).kind).toBe('unavailable');
});
