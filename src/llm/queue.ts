import { LlmError } from './errors.js';
import { ConcurrencyLimiter } from './limiter.js';
import {
  callOptions,
  type ChatMessage,
  type LlmBackend,
  type LlmCallOptions,
  type LlmClient,
  type LlmHealth,
  type LlmLoad,
  type LlmStreamEvent,
} from './types.js';

interface QueueLimits {
  /** Generations running at once; the rest wait in the queue. */
  maxConcurrent: number;
  /** Callers that may wait; beyond that they are turned away at once. */
  maxQueued: number;
  /** How long a caller may wait before being turned away; 0 = forever. */
  queueTimeoutMs: number;
}

/**
 * Decorates any backend with the generation queue: a bounded number of generations run at once,
 * the rest wait or are turned away with a 'busy' error.
 */
export class QueuedLlm implements LlmClient {
  private readonly limiter: ConcurrencyLimiter;

  constructor(
    private readonly inner: LlmBackend,
    limits: QueueLimits,
  ) {
    this.limiter = new ConcurrencyLimiter(
      limits.maxConcurrent,
      limits.maxQueued,
      () => new LlmError('Too many answers are being generated at once', 'busy'),
      limits.queueTimeoutMs,
    );
  }

  get model(): string {
    return this.inner.model;
  }

  /** How many answers are being generated and how many are waiting for a slot. */
  get load(): LlmLoad {
    return this.limiter.stats;
  }

  health(): Promise<LlmHealth> {
    return this.inner.health();
  }

  async *events(messages: ChatMessage[], opts?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent> {
    const options = callOptions(opts);
    // One slot per generation, held until the stream ends, is abandoned or fails.
    const release = await this.limiter.acquire(options.signal);
    try {
      yield* this.inner.events(messages, options);
    } finally {
      release();
    }
  }
}
