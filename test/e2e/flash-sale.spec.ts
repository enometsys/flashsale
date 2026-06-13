import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:8080';

// Identities are unique per run so re-runs never collide with buyers a
// previous run left in the ledger.
const RUN = Date.now().toString(36);
const buyer = (name: string): string => `e2e-${RUN}-${name}@example.com`;

// Stock ceiling for the sold-out drain (spec 6). Above this the spec skips —
// it exists so a misconfigured big sale doesn't turn the suite into a load test.
const DRAIN_MAX = Number(process.env.DRAIN_MAX ?? 100);

async function signIn(page: Page, identifier: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel(/identifier/i).fill(identifier);
  await page.getByRole('button', { name: /continue/i }).click();
  await expect(page.getByRole('button', { name: /buy now|secured/i })).toBeVisible();
}

async function remaining(request: APIRequestContext): Promise<number> {
  const status = (await (await request.get('/api/sale/status')).json()) as {
    remaining: number;
  };
  return status.remaining;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `remaining` after the per-worker status micro-cache (~300ms) has expired. */
async function settledRemaining(request: APIRequestContext): Promise<number> {
  await sleep(400);
  return remaining(request);
}

test.describe('flash-sale browser flow', () => {
  test('signs in and secures the item end to end', async ({ page, request }) => {
    const before = await remaining(request);
    await signIn(page, buyer('alice'));
    await page.getByRole('button', { name: /buy now/i }).click();

    await expect(page.getByText(/secured the item/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /secured/i })).toBeDisabled();
    // The decrement is visible to other clients (fresh request defeats the
    // per-worker status micro-cache's 300ms staleness after a beat).
    await expect.poll(() => remaining(request)).toBe(before - 1);
  });

  test('resumes the session on reload without re-signing in', async ({ page }) => {
    const id = buyer('bob');
    await signIn(page, id);
    await page.getByRole('button', { name: /buy now/i }).click();
    await expect(page.getByText(/secured the item/i)).toBeVisible();

    await page.reload();
    // Straight to the ready phase: no identifier form, same identity, secured.
    await expect(page.getByRole('button', { name: /secured/i })).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await expect(page.getByLabel(/identifier/i)).not.toBeVisible();
  });

  test('lets a user win at most once, even from a fresh browser', async ({ browser, request }) => {
    const id = buyer('carol');
    const first = await browser.newContext();
    const firstPage = await first.newPage();
    await signIn(firstPage, id);
    await firstPage.getByRole('button', { name: /buy now/i }).click();
    await expect(firstPage.getByText(/secured the item/i)).toBeVisible();
    const after = await settledRemaining(request);
    await first.close();

    // Same identifier, brand-new cookie jar: the app recognizes the repeat
    // win up front — Buy is replaced by a disabled "Secured" button and the
    // already-secured hint — and no additional stock is consumed.
    const second = await browser.newContext();
    const page = await second.newPage();
    await signIn(page, id);
    await expect(page.getByRole('button', { name: /secured/i })).toBeDisabled();
    await expect(page.getByText(/already secured your item/i)).toBeVisible();
    expect(await settledRemaining(request)).toBe(after);
    await second.close();
  });

  test('changing identity clears the session for good', async ({ page }) => {
    await signIn(page, buyer('dave'));
    await page.getByRole('button', { name: /\(change\)/i }).click();
    await expect(page.getByLabel(/identifier/i)).toBeVisible();

    // The cookie is gone too: a reload must not resume the abandoned identity.
    await page.reload();
    await expect(page.getByLabel(/identifier/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /buy now|secured/i })).not.toBeVisible();
  });

  test('shows the live sale state: badge, ticking countdown, stock bar', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByText('active', { exact: true })).toBeVisible();
    const countdown = page.locator('strong', { hasText: /^\d{2}:\d{2}:\d{2}$/ });
    await expect(countdown).toBeVisible();
    const t1 = await countdown.textContent();
    await expect(countdown).not.toHaveText(t1 ?? '', { timeout: 3000 });
    await expect(page.getByText(/\d+ left/)).toBeVisible();
  });

  // Last: consumes all remaining stock. Skips on a big sale (see DRAIN_MAX).
  test('rejects a newcomer once stock is gone', async ({ page, playwright, request }) => {
    test.setTimeout(120_000);
    const left = await remaining(request);
    test.skip(left > DRAIN_MAX, `remaining=${left} > DRAIN_MAX=${DRAIN_MAX}; seed a smaller sale`);

    // Drain through the API: one session+purchase per unique identity, each
    // with its OWN cookie jar (the shared `request` fixture has a single jar).
    // The drain goes through nginx, whose purchase zone allows 5 r/s
    // (burst 10) per IP — pace sequentially and retry 429s.
    for (let i = 0; i < left; i++) {
      const ctx = await playwright.request.newContext({ baseURL: BASE_URL });
      try {
        const id = buyer(`drain-${i}`);
        const session = await ctx.post('/api/session', { data: { identifier: id } });
        if (!session.ok()) throw new Error(`session failed: ${session.status()}`);
        for (let attempt = 0; attempt < 10; attempt++) {
          const res = await ctx.post('/api/sale/purchase');
          if (res.status() !== 429) break;
          await sleep(500);
        }
      } finally {
        await ctx.dispose();
      }
      await sleep(200);
    }
    await expect.poll(() => remaining(request), { timeout: 10_000 }).toBe(0);

    await signIn(page, buyer('latecomer'));
    await page.getByRole('button', { name: /buy now/i }).click();
    await expect(page.getByText(/sold out/i)).toBeVisible();
    await expect(page.getByText('0 left')).toBeVisible();
  });
});
