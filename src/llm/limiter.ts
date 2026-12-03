import { LlmError } from './errors.js';

/**
 * Caps how many answers are generated at once.
 *
 * A 4B model on a 4 GB card serves roughly one generation at a time. Without a cap every visitor
 * is admitted immediately and then waits inside Ollama, so with a handful of people the queue
 * outlives the request timeout and everyone gets an error after minutes of nothing. Bounding the
 * queue instead lets the first few wait a few seconds and tells the rest to come back, which is
 * both faster and honest.
 *
 * A slot released while somebody waits is handed to that waiter directly: `active` does not drop
 * in between, so a caller arriving right after the release queues behind the waiter instead of
 * taking a slot that already belongs to it.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiting: { admit: () => void; reject: (error: Error) => void }[] = [];

  constructor(
    private readonly maxActive: number,
    private readonly maxWaiting: number,
    /** Thrown when the queue is full or the wait deadline passes. */
    private readonly onBusy: () => Error,
    /** How long a caller may wait in the queue before being turned away; 0 waits forever. */
    private readonly waitTimeoutMs = 0,
  ) {}

  get stats(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.length };
  }

  /**
   * Resolves with the function that gives the slot back. Rejects at once when overloaded, and with
   * an LlmError of kind 'aborted' when the visitor has already gone away.
   */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw abortedError();
    if (this.active < this.maxActive) {
      this.active++;
    } else {
      if (this.waiting.length >= this.maxWaiting) throw this.onBusy();
      // Resolves only once release() has handed this caller a slot, which `active` already counts.
      await this.wait(signal);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.free();
    };
  }

  /** Passes the slot to the next waiter, or frees it when nobody is waiting. */
  private free(): void {
    const next = this.waiting.shift();
    if (next) next.admit();
    else this.active--;
  }

  private wait(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const entry = {
        admit: () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error: Error) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      // A visitor who closed the tab should free their place in the queue straight away.
      const onAbort = () => {
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
        entry.reject(abortedError());
      };
      if (this.waitTimeoutMs > 0) {
        timer = setTimeout(() => {
          const i = this.waiting.indexOf(entry);
          if (i >= 0) this.waiting.splice(i, 1);
          entry.reject(this.onBusy());
        }, this.waitTimeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
  }
}

function abortedError(): LlmError {
  return new LlmError('Request aborted by client', 'aborted');
}
