import { defineConfig, devices } from '@playwright/test';

// Entry-page check against a production build (next build + next start), not the dev server.
// Run: ENTRY_E2E_SECRET=<32+ bytes> npx playwright test -c playwright.entry.config.ts
const secret = process.env.ENTRY_E2E_SECRET ?? '';

export default defineConfig({
  testDir: './tests/e2e-entry',
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  use: { baseURL: 'http://localhost:3101' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run build && npx next start -p 3101',
    url: 'http://localhost:3101',
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      INGRESS_MODE: 'code',
      INGRESS_SECRET_PILOT: secret,
      TRUSTED_PROXY_HOPS: '0',
    },
  },
});
