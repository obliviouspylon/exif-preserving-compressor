// Browser regression tests. Run through `npm run test:browser`, which sets the
// repo-local cache and browser paths (scripts/local-env.mjs).
import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
const MOCK_PORT = 4174;
const LARGE_MOCK_PORT = 4175;

export default defineConfig({
  testDir: 'tests/browser',
  outputDir: 'test-results',
  fullyParallel: true,
  retries: 0,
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
      use: {
        ...devices['Desktop Firefox'],
        // The repository sits under %APPDATA%. Firefox's content sandbox blocks
        // that path on Windows and every new page crashes with "Target crashed".
        // Turning the sandbox off applies to test runs only.
        launchOptions: { env: { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' } },
      },
    },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: [
    {
      command: `node scripts/serve.mjs ${PORT}`,
      url: `http://127.0.0.1:${PORT}/`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // Mock Immich v4.0.0 (tests/helpers/mock-immich.js). It also serves the
      // app under /compressor/ as deployment mode B, and sends mode C CORS
      // headers to http://localhost:${PORT} only.
      command: `node scripts/mock-immich.mjs ${MOCK_PORT} --static /compressor/ --cors-origin http://localhost:${PORT}`,
      url: `http://127.0.0.1:${MOCK_PORT}/api/server/ping`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // A larger library, for paging tests: the default assets plus 1,200.
      command: `node scripts/mock-immich.mjs ${LARGE_MOCK_PORT} --static /compressor/ --extra 1200 --damage 2:truncate,3:corrupt,4:short,5:html --cors-origin http://localhost:${PORT}`,
      url: `http://127.0.0.1:${LARGE_MOCK_PORT}/api/server/ping`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
