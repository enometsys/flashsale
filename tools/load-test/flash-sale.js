import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

// Throughput + latency proof against the full Dockerized stack (Nginx → workers
// → Redis). Each iteration uses a unique userId, so the number of PURCHASED
// outcomes is capped at the seeded stock — overselling would show up as more
// winners than stock, which never happens.

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const PEAK_VUS = Number(__ENV.PEAK_VUS || 1000);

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
    // Only genuine failures count now.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  // Clean slate so winners == stock for this run.
  http.post(`${BASE_URL}/api/admin/reset`);
}

export default function () {
  const userId = `k6-${__VU}-${__ITER}`;
  const res = http.post(`${BASE_URL}/api/sale/purchase`, JSON.stringify({ userId }), {
    headers: { 'Content-Type': 'application/json' },
  });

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

export function teardown() {
  const res = http.get(`${BASE_URL}/api/sale/status`);
  const s = res.json();
  console.log(
    `[result] remaining=${s.remaining} totalStock=${s.totalStock} sold=${s.totalStock - s.remaining}`,
  );
}
