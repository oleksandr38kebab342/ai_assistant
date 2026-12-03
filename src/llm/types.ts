/** One message of a chat prompt. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type LlmStreamEvent =
  | { text: string; done: false }
  | { text: string; done: true; promptTokens: number; completionTokens: number };

export interface LlmHealth {
  ok: boolean;
  modelAvailable: boolean;
  error?: string;
}

/** Per-call overrides: a short, deterministic helper call (the search rewrite) next to normal answers. */
export interface LlmCallOptions {
  signal?: AbortSignal;
  temperature?: number;
  /** Most tokens to generate for this call. */
  numPredict?: number;
}

/** Generations in flight and queued behind them. */
export interface LlmLoad {
  active: number;
  waiting: number;
}

/**
 * A provider client: one generation per call, no queue. OllamaClient and OpenAiClient implement it;
 * the provider can be swapped without touching the chat pipeline.
 */
export interface LlmBackend {
  readonly model: string;
  /** A bare AbortSignal is the same as `{ signal }`. */
  events(messages: ChatMessage[], options?: AbortSignal | LlmCallOptions): AsyncGenerator<LlmStreamEvent>;
  health(): Promise<LlmHealth>;
}

/** What ChatService and the app get: a backend behind the generation queue, with its load. */
export interface LlmClient extends LlmBackend {
  readonly load: LlmLoad;
}

/** Normalises the second argument of `events`: a bare AbortSignal becomes `{ signal }`. */
export function callOptions(opts?: AbortSignal | LlmCallOptions): LlmCallOptions {
  return opts instanceof AbortSignal ? { signal: opts } : (opts ?? {});
}
