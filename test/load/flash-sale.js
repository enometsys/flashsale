import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter, Gauge } from 'k6/metrics';
import { htmlReport } from './lib/k6-reporter.js';
import { renderText } from './lib/report.js';

// Multi-phase load suite. Targets the API workers directly (BASE_URL=
// http://server:3000) so the edge rate limiter doesn't cap a single-source
// flood. Four scenarios, sequenced by startTime:
//   spike      — herd ramp (closed model); stable identity per VU, so retries
//                test idempotency and the spike consumes at most PEAK_VUS units
//   soak       — constant arrival rate, fresh identity per arrival; sellout
//                lands mid-soak at (TOTAL_STOCK − PEAK_VUS) / SOAK_RPS
//   soak_reads — status polling alongside the soak
//   churn      — post-sellout: repeat winners, fresh identities, status polls

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || '';
// Must come from __ENV (setup() data can't feed `options`); the compose k6
// service passes the same TOTAL_STOCK the seed received, and setup() aborts on
// drift, so the thresholds and the seeded stock can't disagree.
const TOTAL_STOCK = Number(__ENV.TOTAL_STOCK || 1000);

// NOT "K6_PROFILE": k6 treats the K6_ env prefix as its own option namespace.
const PROFILE = __ENV.PROFILE || 'full';
const PROFILES = {
  // ~4.5 min of load. Requires TOTAL_STOCK=20000: sellout ≈ (20000−1000)/200
  // = 95s into the 180s soak.
  full: {
    peakVus: 1000,
    spike: [
      { duration: '5s', target: 500 },
      { duration: '20s', target: 1000 },
      { duration: '5s', target: 0 },
    ],
    soakStart: '40s',
    soakRps: 200,
    soakDuration: '180s',
    statusRps: 100,
    churnStart: '230s',
    churnRps: 300,
    churnDuration: '40s',
  },
  // ~2 min of load. Requires TOTAL_STOCK=3000: sellout ≈ (3000−300)/100 = 27s
  // into the 60s soak.
  ci: {
    peakVus: 300,
    spike: [
      { duration: '5s', target: 150 },
      { duration: '15s', target: 300 },
      { duration: '5s', target: 0 },
    ],
    soakStart: '32s',
    soakRps: 100,
    soakDuration: '60s',
    statusRps: 30,
    churnStart: '97s',
    churnRps: 100,
    churnDuration: '20s',
  },
};
if (!PROFILES[PROFILE]) {
  throw new Error(`unknown PROFILE "${PROFILE}" (expected: ${Object.keys(PROFILES).join(', ')})`);
}
const P = PROFILES[PROFILE];
// Individual env overrides win over the profile preset (exploratory runs).
const PEAK_VUS = Number(__ENV.PEAK_VUS || P.peakVus);
const SOAK_RPS = Number(__ENV.SOAK_RPS || P.soakRps);
const STATUS_RPS = Number(__ENV.STATUS_RPS || P.statusRps);
const CHURN_RPS = Number(__ENV.CHURN_RPS || P.churnRps);

// One counter per ApiStatus value. busy > 0 means load shedding engaged;
// rate_limited > 0 means the stack is missing RATE_LIMIT_MAX=0.
const outcomes = {
  PURCHASED: new Counter('purchased'),
  ALREADY_PURCHASED: new Counter('already_purchased'),
  SOLD_OUT: new Counter('sold_out'),
  SALE_ENDED: new Counter('sale_ended'),
  SALE_NOT_STARTED: new Counter('sale_not_started'),
  INVALID_REQUEST: new Counter('invalid_request'),
  UNAUTHENTICATED: new Counter('unauthenticated'),
  RATE_LIMITED: new Counter('rate_limited'),
  BUSY: new Counter('busy'),
  SERVICE_UNAVAILABLE: new Counter('service_unavailable'),
};
const unknownOutcome = new Counter('unknown_outcome');

// Teardown invariants as threshold-gated gauges rather than a throw: a breach
// still exits nonzero, but the report gets written.
const stockRemainingFinal = new Gauge('stock_remaining_final');
const stockSoldFinal = new Gauge('stock_sold_final');

// 409 SOLD_OUT and 403 (window) are correct outcomes, not failures, so
// http_req_failed only counts real errors. Session/status requests tighten
// this back to 200-only per request.
http.setResponseCallback(http.expectedStatuses(200, 403, 409));
const expectOk = http.expectedStatuses(200);

// gracefulStop is 5s everywhere: the 30s default would bleed spike VUs into
// the soak window.
export const options = {
  // Default trend stats omit p(99); the report tables need it.
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  scenarios: {
    spike: {
      executor: 'ramping-vus',
      exec: 'spike',
      startVUs: 0,
      stages: P.spike,
      gracefulStop: '5s',
      gracefulRampDown: '5s',
    },
    soak: {
      executor: 'constant-arrival-rate',
      exec: 'soak',
      startTime: P.soakStart,
      rate: SOAK_RPS,
      timeUnit: '1s',
      duration: P.soakDuration,
      preAllocatedVUs: Math.max(50, Math.ceil(SOAK_RPS / 2)),
      maxVUs: SOAK_RPS * 2,
      gracefulStop: '5s',
    },
    soak_reads: {
      executor: 'constant-arrival-rate',
      exec: 'pollStatus',
      startTime: P.soakStart,
      rate: STATUS_RPS,
      timeUnit: '1s',
      duration: P.soakDuration,
      preAllocatedVUs: 20,
      maxVUs: Math.max(20, STATUS_RPS),
      gracefulStop: '5s',
    },
    churn: {
      executor: 'constant-arrival-rate',
      exec: 'churn',
      startTime: P.churnStart,
      rate: CHURN_RPS,
      timeUnit: '1s',
      duration: P.churnDuration,
      preAllocatedVUs: Math.max(50, Math.ceil(CHURN_RPS / 2)),
      maxVUs: CHURN_RPS * 2,
      gracefulStop: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    // The oversell gate, counted client-side from response bodies so the
    // status endpoint's display clamp can't mask it.
    purchased: [`count<=${TOTAL_STOCK}`],
    // Latency SLOs. Per-phase thresholds double as the reporting mechanism:
    // k6 only materializes tagged sub-metrics a threshold references.
    http_req_duration: ['p(95)<300', 'p(99)<800'],
    'http_req_duration{name:purchase}': ['p(99)<800'],
    'http_req_duration{scenario:spike}': ['p(95)<300', 'p(99)<800'],
    'http_req_duration{scenario:soak}': ['p(95)<150', 'p(99)<400'],
    'http_req_duration{scenario:churn}': ['p(95)<300', 'p(99)<800'],
    'http_req_duration{name:status}': ['p(99)<200'],
    // Sellout transition must land inside the soak: sold there AND ran dry there.
    'purchased{scenario:soak}': ['count>0'],
    'sold_out{scenario:soak}': ['count>0'],
    // Dropped iterations mean the VU pool or the SUT couldn't hold the rate.
    dropped_iterations: [`count<${SOAK_RPS}`],
    // Teardown invariants (gauges set in teardown()).
    stock_remaining_final: ['value==0'],
    stock_sold_final: [`value==${TOTAL_STOCK}`],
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
  // Reset can't resize a sale; the boundary math assumes seed == env.
  if (status.totalStock !== TOTAL_STOCK) {
    throw new Error(
      `seeded stock (${status.totalStock}) != TOTAL_STOCK env (${TOTAL_STOCK}). ` +
        `Re-seed the stack: TOTAL_STOCK=${TOTAL_STOCK} FORCE_SEED=true docker compose up -d seed`,
    );
  }
  return { totalStock: status.totalStock };
}

function signIn(identifier) {
  http.post(`${BASE_URL}/api/session`, JSON.stringify({ identifier }), {
    headers: { 'Content-Type': 'application/json' },
    responseCallback: expectOk,
  });
}

function purchase() {
  const res = http.post(`${BASE_URL}/api/sale/purchase`, null, { tags: { name: 'purchase' } });
  let status = '';
  try {
    status = res.json('status');
  } catch (_e) {
    status = 'PARSE_ERROR';
  }
  (outcomes[status] ?? unknownOutcome).add(1);
  check(res, {
    'no server error (status < 500)': (r) => r.status < 500,
    'known outcome': () => status in outcomes,
  });
  return status;
}

/** Opening bell: stable identity per herd member, retry-mashing the buy button. */
export function spike() {
  signIn(`k6-spike-${__VU}`);
  purchase();
}

/** Sustained demand: a fresh buyer per arrival, held at SOAK_RPS (open model). */
export function soak() {
  signIn(`k6-soak-${exec.scenario.iterationInTest}`);
  purchase();
}

/** Read mix during the sale; exercises the per-worker status micro-cache. */
export function pollStatus() {
  const res = http.get(`${BASE_URL}/api/sale/status`, {
    tags: { name: 'status' },
    responseCallback: expectOk,
  });
  check(res, {
    'status parses with sane remaining': (r) => {
      try {
        return r.json('remaining') >= 0;
      } catch (_e) {
        return false;
      }
    },
  });
}

/** Post-sellout pressure: winners retrying, newcomers bouncing, pollers polling. */
export function churn() {
  const i = exec.scenario.iterationInTest;
  const roll = i % 10;
  if (roll < 4) {
    // Repeat winner. The soak's earliest identities are guaranteed winners:
    // they arrive in the first seconds, long before the mid-soak sellout.
    signIn(`k6-soak-${i % 500}`);
    purchase();
  } else if (roll < 7) {
    // Fresh identity bouncing off an empty shelf.
    signIn(`k6-churn-${i}`);
    purchase();
  } else {
    pollStatus();
  }
}

export function teardown(data) {
  const s = http.get(`${BASE_URL}/api/sale/status`).json();
  const sold = s.totalStock - s.remaining;
  console.log(`[result] remaining=${s.remaining} totalStock=${s.totalStock} sold=${sold}`);

  // The load far exceeds stock, so the sale must be exactly sold out. These
  // gauges catch a vacuous run; the `purchased` counter threshold is what
  // catches an oversell (`remaining` here is the clamped display value).
  stockRemainingFinal.add(s.remaining);
  stockSoldFinal.add(sold);
  check(s, {
    'fully sold out (remaining === 0)': (st) => st.remaining === 0,
    'sold exactly the seeded stock': (st) => st.totalStock - st.remaining === data.totalStock,
  });
}

export function handleSummary(data) {
  const meta = {
    profile: PROFILE,
    baseUrl: BASE_URL,
    totalStock: TOTAL_STOCK,
    peakVus: PEAK_VUS,
    soakRps: SOAK_RPS,
    statusRps: STATUS_RPS,
    churnRps: CHURN_RPS,
    soakDuration: P.soakDuration,
    churnDuration: P.churnDuration,
    expectedSelloutSecIntoSoak: Math.round((TOTAL_STOCK - PEAK_VUS) / SOAK_RPS),
    finishedAt: new Date().toISOString(),
  };
  const dir = __ENV.RESULTS_DIR || 'test/load/results';
  return {
    [`${dir}/summary.json`]: JSON.stringify({ meta, ...data }, null, 2),
    // Generic thresholds/checks/trends view; the domain detail (per-phase
    // latency, outcomes, invariants) lives in the stdout summary and the JSON.
    [`${dir}/report.html`]: htmlReport(data, {
      title: `flash-sale ${PROFILE} — ${meta.finishedAt}`,
    }),
    stdout: renderText(data, meta),
  };
}
