import { describe, expect, it } from 'vitest';
import { LlmError } from '../../src/llm/errors.js';
import { ConcurrencyLimiter } from '../../src/llm/limiter.js';

const busy = () => new Error('busy');
const make = (active: number, waiting: number) => new ConcurrencyLimiter(active, waiting, busy);

/** Resolves once the microtask queue has drained, so pending acquires can settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('ConcurrencyLimiter', () => {
  it('admits up to the limit straight away', async () => {
    const limiter = make(2, 0);
    await limiter.acquire();
    await limiter.acquire();
    expect(limiter.stats).toEqual({ active: 2, waiting: 0 });
  });

  it('queues the next caller and admits it when a slot frees', async () => {
    const limiter = make(1, 2);
    const release = await limiter.acquire();

    let admitted = false;
    const queued = limiter.acquire().then((r) => {
      admitted = true;
      return r;
    });
    await settle();
    expect(admitted).toBe(false);
    expect(limiter.stats).toEqual({ active: 1, waiting: 1 });

    release();
    await queued;
    expect(admitted).toBe(true);
    expect(limiter.stats).toEqual({ active: 1, waiting: 0 });
  });

  it('gives up waiting when the queue deadline passes', async () => {
    const limiter = new ConcurrencyLimiter(1, 2, busy, 10);
    const release = await limiter.acquire();
    const queued = limiter.acquire();
    await expect(queued).rejects.toThrow('busy');
    expect(limiter.stats.waiting).toBe(0);
    release();
    expect(limiter.stats.active).toBe(0);
  });

  // The point of the cap: past the queue, say so at once instead of letting people wait minutes.
  it('rejects once the queue is full', async () => {
    const limiter = make(1, 1);
    await limiter.acquire();
    const queued = limiter.acquire();
    await settle();

    await expect(limiter.acquire()).rejects.toThrow('busy');
    expect(limiter.stats).toEqual({ active: 1, waiting: 1 });
    void queued.catch(() => {});
  });

  it('serves the queue in order', async () => {
    const limiter = make(1, 5);
    let release = await limiter.acquire();
    const order: number[] = [];
    const queued = [1, 2, 3].map((n) =>
      limiter.acquire().then((r) => {
        order.push(n);
        return r;
      }),
    );

    for (const pending of queued) {
      release();
      release = await pending;
    }
    expect(order).toEqual([1, 2, 3]);
  });

  it('gives up a queued place when the visitor goes away', async () => {
    const limiter = make(1, 2);
    await limiter.acquire();
    const abort = new AbortController();
    const queued = limiter.acquire(abort.signal);
    await settle();
    expect(limiter.stats.waiting).toBe(1);

    abort.abort();
    // The HTTP layer must see a visitor's disconnect as 'aborted', not as an unexpected failure.
    const error = await queued.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(limiter.stats.waiting).toBe(0);
  });

  it('refuses an already-aborted caller without taking a slot', async () => {
    const limiter = make(1, 2);
    const error = await limiter.acquire(AbortSignal.abort()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(limiter.stats).toEqual({ active: 0, waiting: 0 });
  });

  it('ignores a release called twice, so a slot cannot be handed out twice', async () => {
    const limiter = make(1, 2);
    const release = await limiter.acquire();
    release();
    release();
    expect(limiter.stats.active).toBe(0);
  });
});
