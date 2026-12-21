// Gives each test's browser context its own user agent, so a test can pick its
// own requests out of the mock Immich log. Tests in the same browser run in
// parallel against the same mock server, and the browser's default user agent
// is the same in all of them. The tag is appended, so the browser name and
// version stay in the string for code that reads them.
import { test as base } from '@playwright/test';

const defaults = new Map();

async function defaultUserAgent(browser) {
  const key = browser.browserType().name();
  if (!defaults.has(key)) {
    const context = await browser.newContext();
    const page = await context.newPage();
    defaults.set(key, await page.evaluate(() => navigator.userAgent));
    await context.close();
  }
  return defaults.get(key);
}

export const test = base.extend({
  userAgent: async ({ browser }, use, testInfo) => {
    const tag = `pw-test/${testInfo.testId}-${testInfo.retry}-${testInfo.repeatEachIndex}`;
    await use(`${await defaultUserAgent(browser)} ${tag}`);
  },
});

export { expect } from '@playwright/test';
