import type { LlmClient } from './types.js';

/**
 * What the LLM fallback chain reports about itself (src/llm/fallback.ts). The alert notifier
 * (src/alerts/) turns these into Telegram messages; the admin overview reads `LlmChainStatus`.
 * Error texts here never contain an API key: the clients do not put keys into messages.
 */

/** One link of the chain: the local model first, then the cloud fallbacks in order. */
export interface LlmLinkInfo {
  /** Stable id: 'local', 'gemini', 'deepseek'. */
  id: string;
  /** Human name for the admin and the alerts: 'Локальна модель', 'Gemini', 'DeepSeek'. */
  name: string;
  model: string;
  /** True for a provider outside the server (site data leaves it when this link answers). */
  cloud: boolean;
}

export type LlmChainEvent =
  /** The local model failed before it sent any text; the chain moves on to the first fallback. */
  | { type: 'primary_failed'; link: LlmLinkInfo; error: string; at: string }
  /** The local model answered again after a failure (first success after primary_failed). */
  | { type: 'primary_recovered'; link: LlmLinkInfo; at: string }
  /** A cloud fallback answered a request. */
  | { type: 'fallback_used'; link: LlmLinkInfo; at: string }
  /** A cloud fallback failed; the chain moves on to the next one, if any. */
  | { type: 'fallback_failed'; link: LlmLinkInfo; error: string; at: string }
  /** Every link failed: the visitor gets the error answer. */
  | { type: 'all_failed'; errors: Array<{ link: LlmLinkInfo; error: string }>; at: string };

export type LlmChainListener = (event: LlmChainEvent) => void;

/** One link's state for the admin overview. */
export interface LlmLinkStatus extends LlmLinkInfo {
  /** 'down' while the link is being skipped after a failure (see the cooldown in fallback.ts). */
  state: 'ok' | 'down' | 'unknown';
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
}

export interface LlmChainStatus {
  links: LlmLinkStatus[];
  /** Id of the link that answered last, or null before the first answer. */
  lastAnsweredBy: string | null;
}

/**
 * What selectLlm returns: an ordinary LlmClient (model, health and load are the local model's)
 * that also reports its links and their failures.
 */
export interface LlmChain extends LlmClient {
  status(): LlmChainStatus;
  /** Subscribes to chain events; returns the unsubscribe function. A throwing listener is ignored. */
  onEvent(listener: LlmChainListener): () => void;
}
