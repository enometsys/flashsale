import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

// Throughput + concurrency-correctness proof. Targets the API workers directly
// (BASE_URL=http://server:3000) so the edge rate limiter — which would correctly
// throttle a single-source flood — doesn't cap the test. Each iteration verifies a
// unique identifier (request code → verify → session cookie) then attempts one
// purchase, so the number of PURCHASED outcomes is capped at the seeded stock;
// overselling would show as more winners than stock, which never happens.
//
// Requires AUTH_REVEAL_CODES=true on the server so the code is returned to the
// client (mock delivery); this is the documented stress/demo configuration.

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const PEAK_VUS = Number(__ENV.PEAK_VUS || 1000);
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || '';
// Must come from __ENV (setup() data can't feed `options`); the compose k6
// service passes the same TOTAL_STOCK the seed received, so the threshold and
// the seeded stock can't drift apart.
const TOTAL_STOCK = Number(__ENV.TOTAL_STOCK || 1000);

const purchased = new Counter('purchased');
const alreadyPurchased = new Counter('already_purchased');
const soldOut = new Counter('sold_out');

// 409 SOLD_OUT and 403 (window) are *correct* outcomes once stock is gone or the
// sale is closed — not failures. Tell k6 so `http_req_failed` only counts real
// errors (5xx, timeouts, connection resets).
http.setResponseCallback(http.expectedStatuses(200, 403, 409));

export const options = {
  scenarios: {
    rush: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '5s', target: PEAK_VUS / 2 },
        { duration: '20s', target: PEAK_VUS },
        { duration: '5s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    // THE oversell gate: more PURCHASED outcomes than stock fails the run.
    // Counted client-side from response bodies, so it cannot be masked by the
    // status endpoint's display-only `remaining` clamp (Math.max(0, ...)).
    purchased: [`count<=${TOTAL_STOCK}`],
  },
};

export function setup() {
  // Clean slate so winners == stock for this run.
  const res = http.post(`${BASE_URL}/api/admin/reset`, null, {
    headers: { 'X-Admin-Token': ADMIN_TOKEN },
  });
  if (res.status !== 200) {
    throw new Error(
      `admin reset failed (status ${res.status}). Run the stack with ADMIN_RESET_ENABLED=true and a matching ADMIN_TOKEN.`,
    );
  }
  const status = http.get(`${BASE_URL}/api/sale/status`).json();
  return { totalStock: status.totalStock };
}

export default function () {
  const identifier = `k6-${__VU}-${__ITER}`;
  const json = { headers: { 'Content-Type': 'application/json' } };

  // Step 1: request a verification code (mock delivery returns it in the body)...
  const codeRes = http.post(
    `${BASE_URL}/api/session/request`,
    JSON.stringify({ identifier }),
    json,
  );
  let code = '';
  try {
    code = codeRes.json('code');
  } catch (_e) {
    code = '';
  }
  // Step 2: verify to obtain the session cookie (stored in this VU's jar)...
  http.post(`${BASE_URL}/api/session/verify`, JSON.stringify({ identifier, code }), json);
  // Step 3: purchase using that cookie (no body).
  const res = http.post(`${BASE_URL}/api/sale/purchase`);

  let status = '';
  try {
    status = res.json('status');
  } catch (_e) {
    status = 'PARSE_ERROR';
  }

  if (status === 'PURCHASED') purchased.add(1);
  else if (status === 'ALREADY_PURCHASED') alreadyPurchased.add(1);
  else if (status === 'SOLD_OUT') soldOut.add(1);

  check(res, {
    'no server error (status < 500)': (r) => r.status < 500,
    'known outcome': () =>
      ['PURCHASED', 'ALREADY_PURCHASED', 'SOLD_OUT', 'SALE_ENDED', 'SALE_NOT_STARTED'].includes(
        status,
      ),
  });
}

export function teardown(data) {
  const s = http.get(`${BASE_URL}/api/sale/status`).json();
  const sold = s.totalStock - s.remaining;
  console.log(`[result] remaining=${s.remaining} totalStock=${s.totalStock} sold=${sold}`);

  // Hard invariant: the load far exceeds stock, so the sale must be exactly
  // sold out. These status-endpoint checks complement (not replace) the
  // `purchased count<=stock` threshold above: `remaining` here is the clamped
  // display value, so the threshold is what would actually catch an oversell,
  // while `fully sold out` catches a vacuous run that never sold anything.
  const ok = check(s, {
    'fully sold out (remaining === 0)': (st) => st.remaining === 0,
    'sold exactly the seeded stock': (st) => st.totalStock - st.remaining === data.totalStock,
  });
  if (!ok) {
    throw new Error(
      `INVARIANT VIOLATED: remaining=${s.remaining} sold=${sold} totalStock=${s.totalStock}`,
    );
  }
}
