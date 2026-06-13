import { defineConfig, devices } from '@playwright/test';

// Browser-level e2e against the full Docker stack (SPA → nginx → workers →
// Redis → consumer → Postgres). The stack must run with ADMIN_RESET_ENABLED,
// a matching ADMIN_TOKEN, RATE_LIMIT_MAX=0 (single-source traffic), and a
// small TOTAL_STOCK so the sold-out spec can drain it. See README "Testing".
export default defineConfig({
  testDir: '.',
  outputDir: './results',
  globalSetup: './global-setup.ts',
  // Specs share one sale's stock and their order matters (sold-out drains last).
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: './report' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:8080',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
