import type { ChatMessage, LlmBackend, LlmCallOptions, LlmStreamEvent } from './types.js';

/** Removes <think>…</think> blocks of reasoning models from streamed text. */
export class ThinkFilter {
  private buffer = '';
  private thinking = false;

  push(text: string): string {
    this.buffer += text;
    let out = '';
    for (;;) {
      if (this.thinking) {
        const end = this.buffer.indexOf('</think>');
        if (end < 0) {
          this.buffer = this.buffer.slice(-8);
          return out;
        }
        this.buffer = this.buffer.slice(end + '</think>'.length).replace(/^\s+/, '');
        this.thinking = false;
        continue;
      }
      const start = this.buffer.indexOf('<think>');
      if (start >= 0) {
        out += this.buffer.slice(0, start);
        this.buffer = this.buffer.slice(start + '<think>'.length);
        this.thinking = true;
        continue;
      }
      const partial = this.buffer.lastIndexOf('<');
      const keep = partial >= 0 && '<think>'.startsWith(this.buffer.slice(partial)) ? this.buffer.length - partial : 0;
      out += this.buffer.slice(0, this.buffer.length - keep);
      this.buffer = this.buffer.slice(this.buffer.length - keep);
      return out;
    }
  }

  flush(): string {
    const rest = this.thinking ? '' : this.buffer;
    this.buffer = '';
    return rest;
  }
}

/**
 * Wraps a backend so reasoning blocks never reach the visitor. Every call gets a fresh filter,
 * because a filter holds the state of one stream.
 */
export function stripThinking(inner: LlmBackend): LlmBackend {
  return {
    get model(): string {
      return inner.model;
    },
    health: () => inner.health(),
    async *events(messages: ChatMessage[], options?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent> {
      const filter = new ThinkFilter();
      for await (const event of inner.events(messages, options)) {
        const text = filter.push(event.text);
        if (event.done) {
          yield { ...event, text: text + filter.flush() };
          return;
        }
        if (text) yield { text, done: false };
      }
    },
  };
}
