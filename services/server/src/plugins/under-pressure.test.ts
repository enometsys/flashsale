import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import underPressure from '@fastify/under-pressure';
import { ApiStatus } from '@flashsale/shared';

/**
 * These exercise the under-pressure options the app wires in app.ts: the
 * pressureHandler that emits `503 { status: BUSY }` + `Retry-After`, the probe
 * exemption (routes registered before the plugin are never shed), and the
 * healthCheck → 503 path for an unhealthy external dependency.
 */
describe('under-pressure load shedding', () => {
  it('sheds with 503 BUSY + Retry-After via the pressureHandler when over pressure', async () => {
    const app = Fastify();
    const shed: string[] = [];
    // A failing healthCheck is the one deterministic pressure source: the
    // plugin awaits it once at registration, so every request sheds without
    // having to actually saturate the event loop.
    app.register(underPressure, {
      healthCheck: async () => false,
      healthCheckInterval: 60_000,
      retryAfter: 1,
      pressureHandler: (_req, reply, type) => {
        shed.push(type);
        reply.header('retry-after', '1').code(503).send({ status: ApiStatus.BUSY });
      },
    });
    app.get('/x', async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/x' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('BUSY');
    expect(res.headers['retry-after']).toBe('1');
    expect(shed).toContain('healthCheck');

    await app.close();
  });

  it('admits probe routes via a per-route pass-through pressureHandler while others shed', async () => {
    const app = Fastify();
    // Mirrors app.ts: under-pressure's hook fires for EVERY route regardless of
    // registration order, so /health opts out with a config-level handler that
    // replies nothing and returns undefined — the plugin then calls next().
    app.get('/health', { config: { pressureHandler: () => undefined } }, async () => ({
      status: 'ok',
    }));
    app.register(underPressure, {
      healthCheck: async () => false,
      healthCheckInterval: 60_000,
      retryAfter: 1,
      pressureHandler: (_req, reply) => {
        reply.code(503).send({ status: ApiStatus.BUSY });
      },
    });
    app.get('/x', async () => ({ ok: true }));
    await app.ready();

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/x' })).statusCode).toBe(503);

    await app.close();
  });

  it('admits requests on an idle server (no false shedding under the default budget)', async () => {
    const app = Fastify();
    app.register(underPressure, { maxEventLoopDelay: 1000, retryAfter: 1 });
    app.get('/x', async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/x' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    await app.close();
  });

  it('reports unhealthy via exposeStatusRoute when the healthCheck fails', async () => {
    let healthy = true;
    const app = Fastify();
    app.register(underPressure, {
      exposeStatusRoute: '/status',
      healthCheck: async () => healthy,
      retryAfter: 1,
    });
    await app.ready();

    expect((await app.inject({ method: 'GET', url: '/status' })).statusCode).toBe(200);

    healthy = false;
    const down = await app.inject({ method: 'GET', url: '/status' });
    expect(down.statusCode).toBe(503);
    expect(down.headers['retry-after']).toBe('1');

    await app.close();
  });
});
