import type { FastifyInstance } from 'fastify';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Prometheus metrics on `GET /metrics` (internal scrape only — nginx does not
 * route it, see infra/nginx/nginx.conf). A flash sale is fundamentally a
 * metrics problem — decisions by outcome, tail latency, shed pressure — so
 * this ships counters/histograms rather than a tracing stack; OpenTelemetry
 * is the documented production upgrade, not built here.
 *
 * Each app gets its OWN registry: tests build many apps per process, and the
 * prom-client global registry would reject duplicate metric names.
 */

export interface MetricsHandle {
  /** Count a purchase decision by its ApiStatus (PURCHASED, SOLD_OUT, ...). */
  purchaseOutcome(status: string): void;
  /** Count a request shed under load, labelled by the pressure type that tripped. */
  loadShed(type: string): void;
}

export function registerMetrics(app: FastifyInstance): MetricsHandle {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const outcomes = new Counter({
    name: 'flashsale_purchase_outcomes_total',
    help: 'Purchase decisions by outcome status',
    labelNames: ['status'],
    registers: [registry],
  });

  // Shed pressure: incremented for every 503 BUSY under-pressure rejects, keyed
  // by the trip reason (eventLoopDelay, heapUsedBytes, ...). Replaces the old
  // in-flight gauge — under-pressure sheds on event-loop lag/heap, not a count.
  const shed = new Counter({
    name: 'flashsale_load_shed_total',
    help: 'Requests shed under load, by pressure type',
    labelNames: ['type'],
    registers: [registry],
  });

  const duration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration by route (not raw URL — bounded cardinality)',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  });

  app.addHook('onResponse', (req, reply, done) => {
    // Label by the matched route pattern; raw URLs would explode cardinality.
    const route = req.routeOptions.url ?? 'unmatched';
    duration.observe(
      { method: req.method, route, status_code: reply.statusCode },
      reply.elapsedTime / 1000,
    );
    done();
  });

  // Registered synchronously on the root instance: loads before the rate-limit
  // plugin, so internal scrapes are never throttled. The pass-through
  // pressureHandler exempts scrapes from load shedding too (mirrors /health) —
  // pressure is exactly when the metrics matter.
  app.get('/metrics', { config: { pressureHandler: () => undefined } }, async (_req, reply) => {
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  return {
    purchaseOutcome: (status) => outcomes.inc({ status }),
    loadShed: (type) => shed.inc({ type }),
  };
}
