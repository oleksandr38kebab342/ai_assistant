import { LlmError } from './errors.js';
import type { LlmChain, LlmChainEvent, LlmChainListener, LlmChainStatus, LlmLinkInfo } from './events.js';
import type { ChatMessage, LlmCallOptions, LlmClient, LlmHealth, LlmLoad, LlmStreamEvent } from './types.js';

/** One link of the chain: what it reports about itself, and the client that answers for it (queue included). */
export interface FallbackLink {
  info: LlmLinkInfo;
  client: LlmClient;
}

export interface FallbackOptions {
  /** How long the local model is skipped after it failed, before it is tried again. */
  primaryRetryMs: number;
  /** Clock in milliseconds; tests pass a fake one. */
  now?: () => number;
}

/** Longest error text kept in a chain event or in the status. */
const ERROR_TEXT_LIMIT = 300;

interface LinkRecord {
  state: 'unknown' | 'ok' | 'down';
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
}

function cutError(message: string): string {
  return message.slice(0, ERROR_TEXT_LIMIT);
}


/**
 * The answer chain: the local model first, then the cloud fallbacks in order. A link that fails before
 * it sends any text hands the request to the next one; once text has been sent, the error is rethrown,
 * so one answer never mixes two models.
 */
export class FallbackLlm implements LlmChain {
  private readonly records: LinkRecord[];
  private readonly listeners = new Set<LlmChainListener>();
  private readonly now: () => number;
  /** The local model is skipped while `now` is before this moment (ms); 0 when it is not in cooldown. */
  private primaryDownUntil = 0;
  /** Set by the first primary failure and cleared by the next primary success (primary_recovered). */
  private primaryDown = false;
  private lastAnsweredBy: string | null = null;

  constructor(
    private readonly links: FallbackLink[],
    private readonly options: FallbackOptions,
  ) {
    if (links.length === 0) throw new Error('FallbackLlm needs at least the local link');
    this.now = options.now ?? (() => Date.now());
    this.records = links.map(() => ({ state: 'unknown', lastError: null, lastErrorAt: null, lastSuccessAt: null }));
  }

  /** The local model's name, health and load: the chain is the local model until it fails. */
  get model(): string {
    return this.links[0]!.client.model;
  }

  get load(): LlmLoad {
    return this.links[0]!.client.load;
  }

  health(): Promise<LlmHealth> {
    return this.links[0]!.client.health();
  }

  async *events(messages: ChatMessage[], opts?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent> {
    const errors: { link: LlmLinkInfo; error: string }[] = [];
    let lastError: LlmError | undefined;

    for (let index = 0; index < this.links.length; index++) {
      const link = this.links[index]!;
      // The local model is skipped during its cooldown, unless it is the only link there is.
      if (index === 0 && this.links.length > 1 && this.primaryCoolingDown()) continue;

      let yielded = false;
      try {
        for await (const event of link.client.events(messages, opts)) {
          if (event.done) {
            this.recordSuccess(index);
            yield event;
            return;
          }
          if (event.text) {
            yielded = true;
            yield event;
          }
        }
        // The stream ended without a done event: the link finished its answer.
        this.recordSuccess(index);
        return;
      } catch (e) {
        // Anything but an LlmError is a bug, not an outage: it is rethrown as it is (a 500 with its stack in the
        // log, as before the chain existed), never handed to a cloud model.
        if (!(e instanceof LlmError)) throw e;
        const error = e;
        // The visitor went away: nothing to answer, nothing to fall back to.
        if (error.kind === 'aborted') throw error;
        // Text already reached the visitor: the answer cannot continue on another model.
        if (yielded) {
          this.recordMidStream(index, error);
          throw error;
        }
        lastError = error;
        // A full queue is load, not an outage: it is not listed among the failures.
        if (error.kind !== 'busy') errors.push({ link: link.info, error: cutError(error.message) });
        this.recordBeforeText(index, error);
      }
    }

    // Only full queues everywhere is load, not an outage: no all_failed for it.
    if (errors.length > 0) this.emit({ type: 'all_failed', errors, at: this.iso() });
    throw lastError ?? new LlmError('No LLM link answered', 'unavailable');
  }

  status(): LlmChainStatus {
    return {
      links: this.links.map((link, index) => {
        const record = this.records[index]!;
        const coolingDown = index === 0 && this.primaryCoolingDown();
        return {
          ...link.info,
          state: coolingDown ? 'down' : record.state,
          lastError: record.lastError,
          lastErrorAt: record.lastErrorAt,
          lastSuccessAt: record.lastSuccessAt,
        };
      }),
      lastAnsweredBy: this.lastAnsweredBy,
    };
  }

  /** Subscribes to chain events. A listener that throws is ignored, so the answer is never affected. */
  onEvent(listener: LlmChainListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private primaryCoolingDown(): boolean {
    return this.now() < this.primaryDownUntil;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private emit(event: LlmChainEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not break the answer.
      }
    }
  }

  /** A link failed before it sent any text: the chain moves on, and the failure is reported. */
  private recordBeforeText(index: number, error: LlmError): void {
    const link = this.links[index]!;
    const at = this.iso();
    // A full or slow queue is not an outage: no link is marked down or reported for it.
    if (error.kind === 'busy') return;
    if (index === 0) {
      this.markDown(index, error);
      this.primaryDown = true;
      this.primaryDownUntil = this.now() + this.options.primaryRetryMs;
      // primary_failed means "a fallback takes over"; without fallbacks the request ends in all_failed alone.
      if (this.links.length > 1) this.emit({ type: 'primary_failed', link: link.info, error: cutError(error.message), at });
      return;
    }
    this.markDown(index, error);
    this.emit({ type: 'fallback_failed', link: link.info, error: cutError(error.message), at });
  }

  private markDown(index: number, error: LlmError): void {
    const record = this.records[index]!;
    record.state = 'down';
    record.lastError = cutError(error.message);
    record.lastErrorAt = this.iso();
  }

  /** A failure after text was sent: the error is kept for the status, the state is left as it was. */
  private recordMidStream(index: number, error: LlmError): void {
    const record = this.records[index]!;
    record.lastError = cutError(error.message);
    record.lastErrorAt = this.iso();
  }

  private recordSuccess(index: number): void {
    const link = this.links[index]!;
    const at = this.iso();
    const record = this.records[index]!;
    record.state = 'ok';
    record.lastSuccessAt = at;
    this.lastAnsweredBy = link.info.id;
    if (index === 0) {
      this.primaryDownUntil = 0;
      if (this.primaryDown) {
        this.primaryDown = false;
        this.emit({ type: 'primary_recovered', link: link.info, at });
      }
      return;
    }
    this.emit({ type: 'fallback_used', link: link.info, at });
  }
}
