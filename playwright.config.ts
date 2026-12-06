import { defineConfig, devices } from '@playwright/test';

import { DEFAULT_LANGUAGE_KEY } from '@/platform/lib/i18n/constants';

import { configureE2EDatabase } from './tests/server/e2e-database-config';
import { configureE2EStorage } from './tests/server/e2e-storage-config';

configureE2EDatabase();
configureE2EStorage();

const shouldRunVisualTests = process.env.VITE_VISUAL_TEST === 'true';

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests/e2e',
  testIgnore: !shouldRunVisualTests
    ? /visual[/\\].*\.visual\.spec\.ts/
    : undefined,
  /* Max time for the full CI tests */
  globalTimeout: 15 * 60 * 1000,
  /* Max test failure */
  maxFailures: process.env.CI ? 1 : 0,
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* The E2E server uses one shared PGLite database instance. */
  workers: 1,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'html',
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    baseURL: process.env.VITE_BASE_URL,

    /* Collect diagnostics when a test fails in CI. */
    screenshot: 'only-on-failure',
    trace: process.env.CI ? 'retain-on-failure' : 'on-first-retry',
    video: process.env.CI ? 'retain-on-failure' : 'off',
  },

  /* Increase the timeout to absorb initial dev-server compilation. */
  expect: { timeout: 10000 },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'setup',
      // eslint-disable-next-line sonarjs/slow-regex
      testMatch: /.*\.setup\.ts/,
      use: { locale: DEFAULT_LANGUAGE_KEY },
    },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: DEFAULT_LANGUAGE_KEY },
      dependencies: ['setup'],
    },

    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], locale: DEFAULT_LANGUAGE_KEY },
      dependencies: ['setup'],
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'], locale: DEFAULT_LANGUAGE_KEY },
      dependencies: ['setup'],
    },
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    command:
      process.platform === 'win32'
        ? 'node ./run-jiti ./scripts/start-e2e-webserver.ts'
        : 'exec node ./run-jiti ./scripts/start-e2e-webserver.ts',
    env: { VITE_ENV_NAME: 'tests', EMAIL_DELIVERY_DISABLED: 'true' },
    gracefulShutdown: { signal: 'SIGTERM', timeout: 12_000 },
    url: process.env.VITE_BASE_URL,
    reuseExistingServer: false,
  },
});
