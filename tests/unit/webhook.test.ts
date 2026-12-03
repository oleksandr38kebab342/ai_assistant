import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ReindexScheduler, registerWebhookRoutes } from '../../src/knowledge/webhook.js';

const SECRET = 'a'.repeat(16) + 'B'.repeat(16) + '123';
const stats = { documents: 3, created: 1, changed: 0, unchanged: 2, deleted: 0, deletionsSkipped: 0, errors: 0 };

describe('ReindexScheduler', () => {
  it('runs one update for a burst of calls', async () => {
    let runs = 0;
    const scheduler = new ReindexScheduler(async () => (runs++, stats), 20);
    for (let i = 0; i < 5; i++) scheduler.trigger();
    expect(scheduler.status().state).toBe('waiting');
    await scheduler.idle();
    expect(runs).toBe(1);
    expect(scheduler.status().last).toMatchObject({ triggers: 5, stats });
  });

  it('runs once more after a call that arrives during a run, never two at once', async () => {
    let running = 0;
    let overlap = false;
    let runs = 0;
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const scheduler = new ReindexScheduler(async () => {
      running++;
      if (running > 1) overlap = true;
      runs++;
      if (runs === 1) await first;
      running--;
      return stats;
    }, 5);
    scheduler.trigger();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(scheduler.status().state).toBe('running');
    scheduler.trigger();
    scheduler.trigger();
    release();
    await scheduler.idle();
    expect(runs).toBe(2);
    expect(overlap).toBe(false);
  });

  it('keeps the error of a failed run and stays usable', async () => {
    let fail = true;
    const scheduler = new ReindexScheduler(async () => {
      if (fail) throw new Error('qdrant unreachable');
      return stats;
    }, 5);
    scheduler.trigger();
    await scheduler.idle();
    expect(scheduler.status().last?.error).toBe('qdrant unreachable');
    fail = false;
    scheduler.trigger();
    await scheduler.idle();
    expect(scheduler.status().last?.stats).toEqual(stats);
  });
});

describe('webhook routes', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  async function appWith(secret: string | undefined) {
    const app = Fastify({ logger: false });
    apps.push(app);
    const scheduler = new ReindexScheduler(async () => stats, 60_000);
    registerWebhookRoutes(app, { secret, scheduler, rateLimit: {} });
    await app.ready();
    return { app, scheduler };
  }

  it('is not there without a secret, or with one shorter than 32 characters', async () => {
    for (const secret of [undefined, 'short-secret']) {
      const { app } = await appWith(secret);
      expect((await app.inject({ method: 'POST', url: '/api/webhooks/reindex' })).statusCode).toBe(404);
    }
  });

  it('refuses a call without the right secret', async () => {
    const { app, scheduler } = await appWith(SECRET);
    expect((await app.inject({ method: 'POST', url: '/api/webhooks/reindex' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/webhooks/reindex', headers: { 'x-webhook-secret': `${SECRET}x` } })).statusCode).toBe(401);
    expect(scheduler.status().pending).toBe(0);
    scheduler.stop();
  });

  it('queues an update for the secret in x-webhook-secret or as a bearer token, and shows the state', async () => {
    const { app, scheduler } = await appWith(SECRET);
    const a = await app.inject({ method: 'POST', url: '/api/webhooks/reindex', headers: { 'x-webhook-secret': SECRET }, payload: { sys: { id: 'e1' } } });
    expect(a.statusCode).toBe(202);
    expect(a.json()).toMatchObject({ state: 'waiting', pending: 1 });
    const b = await app.inject({ method: 'POST', url: '/api/webhooks/reindex', headers: { authorization: `Bearer ${SECRET}` } });
    expect(b.json()).toMatchObject({ pending: 2 });
    const status = await app.inject({ method: 'GET', url: '/api/webhooks/reindex', headers: { 'x-webhook-secret': SECRET } });
    expect(status.json()).toMatchObject({ state: 'waiting', pending: 2 });
    scheduler.stop();
  });
});
