import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerLoadShedding } from '../../src/plugins/load-shed.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('in-flight load shedding', () => {
  it('admits up to maxInflight concurrently and sheds the rest with 503 BUSY', async () => {
    const app = Fastify();
    registerLoadShedding(app, 2);

    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    app.get('/slow', async () => {
      await gate; // hold the request in-flight
      return { ok: true };
    });
    await app.ready();

    // Fire 6 at once: the first 2 occupy the slots and block on the gate; the
    // remaining 4 observe inflight === 2 and are shed.
    const inflight = Array.from({ length: 6 }, () => app.inject({ method: 'GET', url: '/slow' }));
    await sleep(20); // let all onRequest hooks run
    open();
    const results = await Promise.all(inflight);

    const ok = results.filter((r) => r.statusCode === 200);
    const busy = results.filter((r) => r.statusCode === 503);
    expect(ok.length).toBe(2);
    expect(busy.length).toBe(4);
    expect(busy[0].json().status).toBe('BUSY');
    expect(busy[0].headers['retry-after']).toBe('1');

    await app.close();
  });

  it('never sheds /health even when saturated', async () => {
    const app = Fastify();
    registerLoadShedding(app, 1);

    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    app.get('/x', async () => {
      await gate;
      return { ok: true };
    });
    app.get('/health', async () => ({ status: 'ok' }));
    await app.ready();

    const held = app.inject({ method: 'GET', url: '/x' }); // takes the only slot
    await sleep(20);

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/x' })).statusCode).toBe(503); // shed

    open();
    await held;
    await app.close();
  });

  it('releases the slot after each response so capacity recovers', async () => {
    const app = Fastify();
    registerLoadShedding(app, 1);
    app.get('/x', async () => ({ ok: true }));
    await app.ready();

    // Sequential requests each finish before the next, so none are shed.
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ method: 'GET', url: '/x' })).statusCode).toBe(200);
    }
    await app.close();
  });

  it('is a no-op when maxInflight <= 0', async () => {
    const app = Fastify();
    registerLoadShedding(app, 0);
    app.get('/x', async () => ({ ok: true }));
    await app.ready();

    const results = await Promise.all(
      Array.from({ length: 50 }, () => app.inject({ method: 'GET', url: '/x' })),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    await app.close();
  });
});
