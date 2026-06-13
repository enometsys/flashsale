// Domain-specific stdout summary for the k6 suite: per-phase latency, the
// full outcome distribution, and the invariant verdicts — the things the
// generic HTML report (vendored k6-reporter, see ./k6-reporter.js) doesn't
// know about. handleSummary() in flash-sale.js feeds the standard k6 summary
// `data` object plus run metadata. No remote jslib imports anywhere, so runs
// never depend on a CDN fetch.

const OUTCOME_COUNTERS = [
  'purchased',
  'already_purchased',
  'sold_out',
  'sale_ended',
  'sale_not_started',
  'invalid_request',
  'unauthenticated',
  'rate_limited',
  'busy',
  'service_unavailable',
  'unknown_outcome',
];

// Trend rows worth a line in the latency table, in display order. Sub-metrics
// (tagged variants) only exist in `data` because a threshold references them.
const LATENCY_ROWS = [
  ['http_req_duration', 'all requests'],
  ['http_req_duration{scenario:spike}', 'spike (closed-model herd)'],
  ['http_req_duration{scenario:soak}', 'soak (open-model purchases)'],
  ['http_req_duration{scenario:churn}', 'churn (post-sellout)'],
  ['http_req_duration{name:purchase}', 'purchase decision (all phases)'],
  ['http_req_duration{name:status}', 'status reads (micro-cache)'],
];

function ms(v) {
  if (v === undefined || v === null) return '—';
  return v >= 100 ? `${Math.round(v)}ms` : `${v.toFixed(1)}ms`;
}

function count(data, name) {
  return data.metrics[name]?.values?.count ?? 0;
}

function collectThresholds(data) {
  const rows = [];
  for (const [metric, m] of Object.entries(data.metrics)) {
    for (const [expr, t] of Object.entries(m.thresholds ?? {})) {
      rows.push({ metric, expr, ok: t.ok });
    }
  }
  return rows.sort((a, b) => a.metric.localeCompare(b.metric));
}

function summarize(data, meta) {
  const thresholds = collectThresholds(data);
  const failed = thresholds.filter((t) => !t.ok);
  const reqs = data.metrics.http_reqs?.values ?? {};
  const checks = data.metrics.checks?.values ?? {};
  const latency = LATENCY_ROWS.filter(([name]) => data.metrics[name]).map(([name, label]) => {
    const v = data.metrics[name].values;
    return { label, med: v.med, p95: v['p(95)'], p99: v['p(99)'], max: v.max };
  });
  const outcomes = OUTCOME_COUNTERS.map((name) => ({ name, count: count(data, name) }));
  return {
    ok: failed.length === 0,
    failed,
    thresholds,
    durationSec: (data.state?.testRunDurationMs ?? 0) / 1000,
    totalReqs: reqs.count ?? 0,
    rps: reqs.rate ?? 0,
    checksRate: checks.rate ?? 0,
    latency,
    outcomes,
    purchased: count(data, 'purchased'),
    soakPurchased: count(data, 'purchased{scenario:soak}'),
    soakSoldOut: count(data, 'sold_out{scenario:soak}'),
    droppedIterations: count(data, 'dropped_iterations'),
    remainingFinal: data.metrics.stock_remaining_final?.values?.value,
    soldFinal: data.metrics.stock_sold_final?.values?.value,
    meta,
  };
}

export function renderText(data, meta) {
  const s = summarize(data, meta);
  const lines = [];
  const bar = '─'.repeat(64);
  lines.push('');
  lines.push(bar);
  lines.push(
    `  FLASH-SALE LOAD SUITE — ${s.ok ? 'ALL THRESHOLDS PASSED ✓' : `${s.failed.length} THRESHOLD(S) FAILED ✗`}`,
  );
  lines.push(bar);
  lines.push(
    `  profile=${meta.profile}  stock=${meta.totalStock}  peakVus=${meta.peakVus}  soak=${meta.soakRps}rps/${meta.soakDuration}  churn=${meta.churnRps}rps/${meta.churnDuration}`,
  );
  lines.push(
    `  ${s.totalReqs.toLocaleString()} requests in ${s.durationSec.toFixed(1)}s  (~${Math.round(s.rps).toLocaleString()} req/s)  checks ${(s.checksRate * 100).toFixed(2)}%`,
  );
  lines.push('');
  lines.push('  latency                                    med      p95      p99      max');
  for (const l of s.latency) {
    lines.push(
      `  ${l.label.padEnd(40)}${ms(l.med).padStart(7)}${ms(l.p95).padStart(9)}${ms(l.p99).padStart(9)}${ms(l.max).padStart(9)}`,
    );
  }
  lines.push('');
  lines.push('  outcomes');
  for (const o of s.outcomes) {
    if (o.count > 0 || ['purchased', 'already_purchased', 'sold_out'].includes(o.name)) {
      lines.push(`  ${o.name.padEnd(24)}${o.count.toLocaleString().padStart(12)}`);
    }
  }
  lines.push('');
  lines.push('  invariants');
  lines.push(
    `  winners vs stock          ${s.purchased.toLocaleString()} / ${meta.totalStock.toLocaleString()}  (oversold: ${Math.max(0, s.purchased - meta.totalStock)})`,
  );
  lines.push(`  final remaining           ${s.remainingFinal ?? '—'}  (must be 0)`);
  lines.push(`  final sold                ${s.soldFinal ?? '—'}  (must be ${meta.totalStock})`);
  lines.push(
    `  sellout inside soak       ${s.soakPurchased > 0 && s.soakSoldOut > 0 ? 'yes' : 'NO'}  (soak purchased=${s.soakPurchased.toLocaleString()}, soak sold_out=${s.soakSoldOut.toLocaleString()}; expected ~${meta.expectedSelloutSecIntoSoak}s in)`,
  );
  lines.push(`  dropped iterations        ${s.droppedIterations}`);
  if (s.failed.length > 0) {
    lines.push('');
    lines.push('  FAILED THRESHOLDS');
    for (const t of s.failed) lines.push(`  ✗ ${t.metric}: ${t.expr}`);
  }
  lines.push(bar);
  lines.push('');
  return lines.join('\n');
}
