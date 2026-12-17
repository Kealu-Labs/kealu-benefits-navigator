/**
 * Entry page against `next build` + `next start`. Needs ENTRY_E2E_SECRET (32+ bytes), the same
 * value the server gets as INGRESS_SECRET_PILOT (see playwright.entry.config.ts).
 */
import { test, expect } from '@playwright/test';
import { deriveCode } from '../../src/lib/ingress';

const secret = process.env.ENTRY_E2E_SECRET ?? '';
const goodCode = () => deriveCode(secret, Math.floor(Date.now() / 1000 / 600));

test.skip(secret.length < 32, 'ENTRY_E2E_SECRET not set');

test('a valid code enters, lands on / and leaves no fragment', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
    expect(r.url()).not.toContain(goodCode());
  });
  await page.goto(`/enter#${goodCode()}`);
  await page.waitForURL((u) => u.pathname === '/');
  expect(page.url()).not.toContain('#');
  expect(posts.filter((u) => u.endsWith('/api/session/enter'))).toHaveLength(1);
});

test('the fragment stays out of the address after a router refresh', async ({ page }) => {
  await page.goto('/enter#NOTAVALIDCODE');
  await expect(page.getByRole('status')).toContainText(/did not work|enlace|链接/);
  expect(await page.evaluate(() => location.href)).not.toContain('#');
  const hasRouter = await page.evaluate(() => typeof (window as any).next?.router?.refresh === 'function');
  expect(hasRouter).toBe(true);
  await page.evaluate(() => (window as any).next.router.refresh());
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => location.href)).not.toContain('#');
  expect(await page.evaluate(() => location.hash)).toBe('');
});

test('a visitor with progress is asked before the session is replaced', async ({ page }) => {
  await page.route('**/api/session', (route) =>
    route.fulfill({
      json: { exists: true, currentTier: 1, messages: [{ role: 'user', content: 'hi' }], runId: null, runStatus: 'idle' },
    }),
  );
  let enterPosts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/session/enter')) enterPosts++;
  });
  await page.goto(`/enter#${goodCode()}`);
  await expect(page.getByRole('button', { name: /start over/i })).toBeVisible();
  expect(enterPosts).toBe(0);
  await page.getByRole('button', { name: /start over/i }).click();
  await page.waitForURL((u) => u.pathname === '/');
  expect(enterPosts).toBe(1);
});

test('a failed progress check submits nothing', async ({ page }) => {
  await page.route('**/api/session', (route) => route.fulfill({ status: 500, body: '{}' }));
  let enterPosts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/session/enter')) enterPosts++;
  });
  await page.goto(`/enter#${goodCode()}`);
  await expect(page.getByRole('status')).toContainText(/not available|disponible|不可用/);
  expect(enterPosts).toBe(0);
});

test('a valid entry leaves no code in the address after going back', async ({ page }) => {
  await page.goto('/');
  const before = await page.evaluate(() => history.length);
  await page.goto(`/enter#${goodCode()}`);
  await page.waitForURL((u) => u.pathname === '/');
  // One new entry at most: the /enter entry was replaced, not kept beside a copy with the code.
  expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(before + 1);
  await page.goBack();
  expect(page.url()).not.toContain(goodCode());
  expect(page.url()).not.toContain('#');
});
