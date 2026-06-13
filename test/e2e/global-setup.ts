const BASE_URL = process.env.BASE_URL ?? 'http://localhost:8080';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? '';

/** Reset the sale to a clean slate and verify the stack is ready for e2e. */
export default async function globalSetup(): Promise<void> {
  const reset = await fetch(`${BASE_URL}/api/admin/reset`, {
    method: 'POST',
    headers: { 'X-Admin-Token': ADMIN_TOKEN },
  }).catch((err: unknown) => {
    throw new Error(`stack unreachable at ${BASE_URL}: ${String(err)}`);
  });
  if (reset.status !== 200) {
    throw new Error(
      `admin reset failed (status ${reset.status}). Run the stack with ` +
        `ADMIN_RESET_ENABLED=true, a matching ADMIN_TOKEN, and RATE_LIMIT_MAX=0 — ` +
        `and pass the same ADMIN_TOKEN to this suite.`,
    );
  }
  const status = (await (await fetch(`${BASE_URL}/api/sale/status`)).json()) as {
    status: string;
    totalStock: number;
  };
  if (status.status !== 'active') {
    throw new Error(`sale is "${status.status}", not active — re-seed with FORCE_SEED=true`);
  }
}
