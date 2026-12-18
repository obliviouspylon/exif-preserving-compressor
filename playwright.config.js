// Browser regression tests. Run through `npm run test:browser`, which sets the
// repo-local cache and browser paths (scripts/local-env.mjs).
import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;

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
  webServer: {
    command: `node scripts/serve.mjs ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
