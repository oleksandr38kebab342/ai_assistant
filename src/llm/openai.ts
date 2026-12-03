import { LLM_HEALTH_TIMEOUT_MS } from './constants.js';
import { LlmError, toLlmError } from './errors.js';
import { readLines } from './lines.js';
import {
  callOptions,
  type ChatMessage,
  type LlmBackend,
  type LlmCallOptions,
  type LlmHealth,
  type LlmStreamEvent,
} from './types.js';

interface OpenAiClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  /** Defaults used when a caller does not pass per-call options. */
  temperature?: number;
  numPredict?: number;
  /**
   * The base URL already carries the API version (Gemini `/v1beta/openai`, DeepSeek's root): the paths
   * are then `<base>/chat/completions` and `<base>/models`, without `/v1`.
   */
  versionedBase?: boolean;
  /** Fields merged into the chat request body, for provider switches such as `reasoning_effort`. */
  extraBody?: Record<string, unknown>;
}

interface OpenAiHealth extends LlmHealth {
  models?: string[];
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

interface OpenAiChunk {
  choices?: {
    delta?: { content?: string | null };
    message?: { content?: string | null };
  }[];
  usage?: OpenAiUsage;
  error?: string | { message?: string };
}

interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
}

type ParsedLine = { kind: 'done' } | { kind: 'text'; text: string } | { kind: 'none' };

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Client for OpenAI-compatible chat-completion APIs (vLLM, LM Studio, OpenRouter, OpenAI).
 * One generation per call; the queue lives in QueuedLlm, the same as for Ollama.
 */
export class OpenAiClient implements LlmBackend {
  constructor(private readonly options: OpenAiClientOptions) {}

  get model(): string {
    return this.options.model;
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * `{baseUrl}/v1/...`, without doubling the prefix when the configured base already ends in /v1
   * (OpenRouter's documented base URL is https://openrouter.ai/api/v1). With `versionedBase` the
   * base already holds the version, so the `/v1` of the path is dropped instead.
   */
  private endpoint(path: string): string {
    const base = this.options.baseUrl.replace(/\/+$/, '');
    if (this.options.versionedBase) return `${base}${path.replace(/^\/v1/, '')}`;
    const suffix = /\/v1$/.test(base) ? path.replace(/^\/v1/, '') : path;
    return `${base}${suffix}`;
  }

  /** Authorization is sent only when a key is configured. The key is never logged. */
  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    return headers;
  }

  private body(messages: ChatMessage[], options: LlmCallOptions): string {
    // extraBody goes first, so the fields this client depends on (model, messages, stream) always win.
    return JSON.stringify({
      ...this.options.extraBody,
      model: this.options.model,
      messages,
      stream: true,
      ...(options.temperature ?? this.options.temperature) === undefined
        ? {}
        : { temperature: options.temperature ?? this.options.temperature },
      ...(options.numPredict ?? this.options.numPredict) === undefined
        ? {}
        : { max_tokens: options.numPredict ?? this.options.numPredict },
    });
  }

  private translate(e: unknown, signal?: AbortSignal): LlmError {
    return toLlmError(e, signal, this.timeoutMs, `OpenAI-compatible endpoint is not reachable at ${this.options.baseUrl}`);
  }

  /**
   * Streams answer text. The second argument may be an AbortSignal (what ChatService passes) or an
   * options object. Every event is Ollama-shaped; the last one carries the token counts.
   */
  async *events(messages: ChatMessage[], opts?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent> {
    const options = callOptions(opts);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await fetch(this.endpoint('/v1/chat/completions'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...this.authHeaders(),
        },
        body: this.body(messages, options),
        signal: combined,
      });
    } catch (e) {
      throw this.translate(e, options.signal);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new LlmError(
        `OpenAI-compatible endpoint returned HTTP ${res.status}: ${detail.slice(0, 300)}`,
        'unavailable',
        res.status,
      );
    }
    if (!res.body) throw new LlmError('Empty response from OpenAI-compatible endpoint', 'unavailable');

    const totals: UsageTotals = { promptTokens: 0, completionTokens: 0 };
    // A 200 body with text but no SSE data at all (a proxy or login page) is a failure, not an empty answer.
    let sawData = false;
    let sawOther = false;
    try {
      for await (const line of readLines(res.body)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:')) sawData = true;
        else if (trimmed && !trimmed.startsWith(':')) sawOther = true;
        const parsed = this.parseLine(line, totals);
        if (parsed.kind === 'done') {
          yield { text: '', done: true, ...totals };
          return;
        }
        if (parsed.kind === 'text') yield { text: parsed.text, done: false };
      }
      if (!sawData && sawOther) throw new LlmError('OpenAI-compatible endpoint did not send an event stream', 'unavailable');
      // A few servers end the stream without [DONE]; still finish cleanly.
      yield { text: '', done: true, ...totals };
    } catch (e) {
      throw this.translate(e, options.signal);
    }
  }

  /** Parses one SSE line; usage is accumulated into `totals`. */
  private parseLine(line: string, totals: UsageTotals): ParsedLine {
    const trimmed = line.trim();
    // Blank lines separate events; lines starting with ":" are SSE comments/keep-alives.
    if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return { kind: 'none' };
    const data = trimmed.slice('data:'.length).trim();
    if (!data) return { kind: 'none' };
    if (data === '[DONE]') return { kind: 'done' };

    let chunk: OpenAiChunk;
    try {
      chunk = JSON.parse(data) as OpenAiChunk;
    } catch {
      // Ignore non-JSON data lines rather than aborting an otherwise healthy stream.
      return { kind: 'none' };
    }

    if (chunk.error) {
      const message =
        typeof chunk.error === 'string' ? chunk.error : (chunk.error.message ?? 'LLM returned an error');
      throw new LlmError(message, 'unavailable');
    }
    if (chunk.usage) {
      if (chunk.usage.prompt_tokens !== undefined) totals.promptTokens = chunk.usage.prompt_tokens;
      if (chunk.usage.completion_tokens !== undefined) totals.completionTokens = chunk.usage.completion_tokens;
    }
    const text = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? '';
    return text ? { kind: 'text', text } : { kind: 'none' };
  }

  async health(): Promise<OpenAiHealth> {
    try {
      const res = await fetch(this.endpoint('/v1/models'), {
        headers: { accept: 'application/json', ...this.authHeaders() },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, LLM_HEALTH_TIMEOUT_MS)),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return { ok: false, modelAvailable: false, error: `HTTP ${res.status}: ${detail.slice(0, 300)}` };
      }
      const data = (await res.json()) as { data?: { id?: string }[] };
      const models = (data.data ?? [])
        .map((m) => m.id)
        .filter((id): id is string => typeof id === 'string');
      const wanted = this.options.model;
      // Providers may list "org/model" for a configured short name (or the reverse).
      const modelAvailable = models.some((id) => id === wanted || id.endsWith(`/${wanted}`) || wanted.endsWith(`/${id}`));
      return { ok: true, modelAvailable, models };
    } catch (e) {
      return { ok: false, modelAvailable: false, error: (e as Error).message };
    }
  }
}
