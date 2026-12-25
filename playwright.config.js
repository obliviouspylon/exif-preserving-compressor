// Browser regression tests. Run through `npm run test:browser`, which sets the
// repo-local cache and browser paths (scripts/local-env.mjs).
import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

// Browser-only mode: static/ served as plain files, as on GitHub Pages.
const PORT = 4173;
// Mock Immich v4.0.0 servers (tests/helpers/mock-immich.js). Browsers never
// call them; the photo servers below pass calls through to them.
const MOCK_PORT = 4174;
const LARGE_MOCK_PORT = 4175;
// Server mode: the photo server (server/index.mjs) in front of each mock, and
// one without IMMICH_URL.
const PHOTO_PORT = 4176;
const LARGE_PHOTO_PORT = 4177;
const BARE_PHOTO_PORT = 4178;

// ExifTool (S04): the server in front of the main mock uses the copy
// downloaded into .cache/tools for development, when there is one. The bare
// server names a program that does not exist, so its message is the same on
// every machine.
const EXIFTOOL_DIR = fileURLToPath(new URL('./.cache/tools/exiftool/Image-ExifTool-13.70', import.meta.url));
const exiftoolEnv = port => port === PHOTO_PORT && existsSync(`${EXIFTOOL_DIR}/exiftool`)
  ? { EXIFTOOL_DIR }
  : { EXIFTOOL_PATH: `${EXIFTOOL_DIR}/no-such-exiftool` };

const photoServer = (port, immichPort) => ({
  command: `node server/index.mjs ${port}`,
  url: `http://127.0.0.1:${port}/api/status`,
  env: { ...(immichPort ? { IMMICH_URL: `http://127.0.0.1:${immichPort}` } : {}), ...exiftoolEnv(port) },
  reuseExistingServer: false,
  timeout: 30_000,
});

// Screenshots differ between browser engines, so one engine is compared.
const SCREENSHOTS = /ux-baseline/;

// Tests whose result comes from a server, ExifTool or plain logic, not from
// the browser, carry @chromium in their title and run there only. Each feature
// keeps tests that run in every browser.
const CHROMIUM_ONLY = /@chromium/;

export default defineConfig({
  testDir: 'tests/browser',
  outputDir: 'test-results',
  fullyParallel: true,
  retries: 0,
  // Each photo test already runs several threads. More tests at once take as
  // long in total and only bring each one closer to its time limit.
  workers: Math.min(3, Math.max(1, Math.floor(availableParallelism() / 2))),
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    acceptDownloads: true,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'firefox',
      testIgnore: SCREENSHOTS,
      grepInvert: CHROMIUM_ONLY,
      use: {
        ...devices['Desktop Firefox'],
        // The repository sits under %APPDATA%. Firefox's content sandbox blocks
        // that path on Windows and every new page crashes with "Target crashed".
        // Turning the sandbox off applies to test runs only.
        launchOptions: { env: { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' } },
      },
    },
    {
      name: 'webkit',
      testIgnore: SCREENSHOTS,
      // The compressor draws in OffscreenCanvas inside its worker, which
      // Playwright's Windows WebKit build does not have.
      grepInvert: [/@compress/, CHROMIUM_ONLY],
      use: { ...devices['Desktop Safari'] },
    },
  ],
  webServer: [
    {
      command: `node scripts/serve.mjs ${PORT}`,
      url: `http://127.0.0.1:${PORT}/`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `node scripts/mock-immich.mjs ${MOCK_PORT}`,
      url: `http://127.0.0.1:${MOCK_PORT}/api/server/ping`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // A larger library, for paging tests: the default assets plus 1,200.
      command: `node scripts/mock-immich.mjs ${LARGE_MOCK_PORT} --extra 1200 --damage 2:truncate,3:corrupt,4:short,5:html`,
      url: `http://127.0.0.1:${LARGE_MOCK_PORT}/api/server/ping`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    photoServer(PHOTO_PORT, MOCK_PORT),
    photoServer(LARGE_PHOTO_PORT, LARGE_MOCK_PORT),
    photoServer(BARE_PHOTO_PORT, null),
  ],
});
