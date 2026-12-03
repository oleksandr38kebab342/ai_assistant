import { describe, expect, it } from 'vitest';
import { ConcurrencyLimiter } from '../../src/llm/limiter.js';

const busy = () => new Error('busy');

/** Resolves once the microtask queue has drained, so pending acquires can settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('ConcurrencyLimiter slot handover', () => {
  // Before the fix, release() lowered `active` before the waiter ran, so a call made synchronously
  // after the release took the free slot and the waiter then added a second one.
  it('does not let a call made right after release take the slot handed to a waiter', async () => {
    const limiter = new ConcurrencyLimiter(1, 2, busy);
    const release = await limiter.acquire();
    const first = limiter.acquire();
    release();
    const second = limiter.acquire();
    let secondAdmitted = false;
    void second.then(() => {
      secondAdmitted = true;
    });

    const releaseFirst = await first;
    await settle();
    expect(secondAdmitted).toBe(false);
    expect(limiter.stats).toEqual({ active: 1, waiting: 1 });

    releaseFirst();
    await second;
    expect(limiter.stats).toEqual({ active: 1, waiting: 0 });
  });

  it('never runs more generations than the limit while callers come and go', async () => {
    const limiter = new ConcurrencyLimiter(2, 10, busy);
    let running = 0;
    let peak = 0;
    const work = async (): Promise<void> => {
      const release = await limiter.acquire();
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      release();
    };
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => work()));
    expect(peak).toBeLessThanOrEqual(2);
    expect(limiter.stats).toEqual({ active: 0, waiting: 0 });
  });
});
