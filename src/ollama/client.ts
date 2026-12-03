import { LLM_HEALTH_TIMEOUT_MS } from '../llm/constants.js';
import { LlmError, toLlmError } from '../llm/errors.js';
import { readLines } from '../llm/lines.js';
import {
  callOptions,
  type ChatMessage,
  type LlmBackend,
  type LlmCallOptions,
  type LlmHealth,
  type LlmStreamEvent,
} from '../llm/types.js';

interface OllamaOptions {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  numCtx: number;
  /** Layers kept on the GPU; unset lets Ollama decide, which it does conservatively. */
  numGpu?: number;
  maxTokens: number;
  temperature: number;
  think?: boolean;
  keepAlive: string;
}

interface OllamaChunk {
  message?: { content?: string };
  done?: boolean;
  error?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Client for Ollama's native /api/chat. One generation per call; the queue lives in QueuedLlm. */
export class OllamaClient implements LlmBackend {
  constructor(private readonly options: OllamaOptions) {}

  get model(): string {
    return this.options.model;
  }

  /**
   * `{baseUrl}/api/...`. The base is joined as a string, not with `new URL(path, base)`, which would
   * drop a path prefix such as `/ollama` when Ollama sits behind a reverse proxy.
   */
  private endpoint(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  private body(messages: ChatMessage[], stream: boolean, overrides: LlmCallOptions = {}): string {
    const { model, numCtx, numGpu, think, keepAlive } = this.options;
    const maxTokens = overrides.numPredict ?? this.options.maxTokens;
    const temperature = overrides.temperature ?? this.options.temperature;
    return JSON.stringify({
      model,
      messages,
      stream,
      keep_alive: keepAlive,
      ...(think === undefined ? {} : { think }),
      options: { num_ctx: numCtx, num_predict: maxTokens, temperature, ...(numGpu === undefined ? {} : { num_gpu: numGpu }) },
    });
  }

  private async request(
    messages: ChatMessage[],
    stream: boolean,
    signal?: AbortSignal,
    overrides: LlmCallOptions = {},
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(this.endpoint('/api/chat'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: this.body(messages, stream, overrides),
        signal: combined,
      });
    } catch (e) {
      throw this.translate(e, signal);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new LlmError(`Ollama returned HTTP ${res.status}: ${detail.slice(0, 300)}`, 'unavailable', res.status);
    }
    return res;
  }

  private translate(e: unknown, signal?: AbortSignal): LlmError {
    return toLlmError(e, signal, this.options.timeoutMs, `Ollama is not reachable at ${this.options.baseUrl}`);
  }

  /** Streams answer text; the last event carries token statistics. */
  async *events(messages: ChatMessage[], opts?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent> {
    const options = callOptions(opts);
    const res = await this.request(messages, true, options.signal, options);
    if (!res.body) throw new LlmError('Empty response from Ollama', 'unavailable');
    try {
      for await (const raw of readLines(res.body)) {
        const line = raw.trim();
        if (!line) continue;
        let chunk: OllamaChunk;
        try {
          chunk = JSON.parse(line) as OllamaChunk;
        } catch {
          // Each line of Ollama's stream is a complete JSON object. Anything else (an HTML page from
          // a proxy, for example) must not pass for an empty answer or for "not reachable".
          throw new LlmError('Ollama sent an unreadable line in the answer stream', 'unavailable');
        }
        if (chunk.error) throw new LlmError(chunk.error, 'unavailable');
        const text = chunk.message?.content ?? '';
        if (chunk.done) {
          yield {
            text,
            done: true,
            promptTokens: chunk.prompt_eval_count ?? 0,
            completionTokens: chunk.eval_count ?? 0,
          };
          return;
        }
        if (text) yield { text, done: false };
      }
    } catch (e) {
      throw this.translate(e, options.signal);
    }
  }

  async health(): Promise<LlmHealth> {
    try {
      const res = await fetch(this.endpoint('/api/tags'), { signal: AbortSignal.timeout(LLM_HEALTH_TIMEOUT_MS) });
      const data = (await res.json()) as { models?: { name: string }[] };
      const names = (data.models ?? []).map((m) => m.name);
      const wanted = this.options.model.includes(':') ? this.options.model : `${this.options.model}:latest`;
      return { ok: true, modelAvailable: names.includes(wanted) };
    } catch (e) {
      return { ok: false, modelAvailable: false, error: (e as Error).message };
    }
  }
}
