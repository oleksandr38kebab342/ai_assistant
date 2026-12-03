import type { Env } from '../config/env.js';
import { OllamaClient } from '../ollama/client.js';
import { FallbackLlm, type FallbackLink } from './fallback.js';
import type { LlmChain } from './events.js';
import { QueuedLlm } from './queue.js';
import { OpenAiClient } from './openai.js';
import { stripThinking } from './think.js';
import type { LlmBackend, LlmClient } from './types.js';

/** The environment fields the selector reads; their defaults live in src/config/env.ts only. */
export type SelectLlmEnv = Pick<
  Env,
  | 'LLM_PROVIDER'
  | 'OLLAMA_URL'
  | 'LLM_MODEL'
  | 'LLM_BASE_URL'
  | 'LLM_API_KEY'
  | 'LLM_TIMEOUT_MS'
  | 'LLM_TEMPERATURE'
  | 'LLM_MAX_TOKENS'
  | 'LLM_NUM_CTX'
  | 'LLM_NUM_GPU'
  | 'LLM_THINK'
  | 'LLM_KEEP_ALIVE'
  | 'LLM_MAX_CONCURRENT'
  | 'LLM_MAX_QUEUED'
  | 'LLM_QUEUE_TIMEOUT_MS'
  | 'GEMINI_API_KEY'
  | 'GEMINI_MODEL'
  | 'GEMINI_BASE_URL'
  | 'DEEPSEEK_API_KEY'
  | 'DEEPSEEK_MODEL'
  | 'DEEPSEEK_BASE_URL'
  | 'LLM_FALLBACK_TIMEOUT_MS'
  | 'LLM_FALLBACK_MAX_CONCURRENT'
  | 'LLM_PRIMARY_RETRY_MS'
>;

/** Builds the provider client for LLM_PROVIDER, without the queue or the think filter. */
function createBackend(env: SelectLlmEnv): LlmBackend {
  if (env.LLM_PROVIDER === 'ollama') {
    return new OllamaClient({
      baseUrl: env.OLLAMA_URL,
      model: env.LLM_MODEL,
      timeoutMs: env.LLM_TIMEOUT_MS,
      numCtx: env.LLM_NUM_CTX,
      numGpu: env.LLM_NUM_GPU,
      maxTokens: env.LLM_MAX_TOKENS,
      temperature: env.LLM_TEMPERATURE,
      think: env.LLM_THINK,
      keepAlive: env.LLM_KEEP_ALIVE,
    });
  }
  const baseUrl = env.LLM_BASE_URL?.trim();
  if (!baseUrl) {
    throw new Error(
      'LLM_PROVIDER=openai requires LLM_BASE_URL (for example http://localhost:8000, '
        + 'http://localhost:1234 or https://openrouter.ai/api/v1)',
    );
  }
  return new OpenAiClient({
    baseUrl,
    apiKey: env.LLM_API_KEY?.trim() || undefined,
    model: env.LLM_MODEL,
    timeoutMs: env.LLM_TIMEOUT_MS,
    temperature: env.LLM_TEMPERATURE,
    numPredict: env.LLM_MAX_TOKENS,
  });
}

/** A cloud fallback that is configured: it exists only when its API key is set. */
interface CloudSpec {
  id: string;
  name: string;
  apiKey: string | undefined;
  model: string;
  baseUrl: string;
  /** Provider switch merged into the request body: thinking cannot be turned off on Gemini 3. */
  extraBody: Record<string, unknown>;
}

function cloudSpecs(env: SelectLlmEnv): CloudSpec[] {
  const specs: CloudSpec[] = [
    {
      id: 'gemini',
      name: 'Gemini',
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL,
      baseUrl: env.GEMINI_BASE_URL,
      extraBody: { reasoning_effort: 'minimal' },
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      apiKey: env.DEEPSEEK_API_KEY,
      model: env.DEEPSEEK_MODEL,
      baseUrl: env.DEEPSEEK_BASE_URL,
      extraBody: { reasoning_effort: 'none' },
    },
  ];
  return specs.filter((spec) => spec.apiKey !== undefined);
}

/**
 * The only way to build the LLM client: the local provider first, then every cloud fallback whose key
 * is set (Gemini, then DeepSeek). Each link has reasoning blocks stripped and its generations go through
 * its own queue.
 */
export function selectLlm(env: SelectLlmEnv): LlmChain {
  const local = createBackend(env);
  const links: FallbackLink[] = [
    {
      info: { id: 'local', name: 'Локальна модель', model: local.model, cloud: false },
      client: new QueuedLlm(stripThinking(local), {
        maxConcurrent: env.LLM_MAX_CONCURRENT,
        maxQueued: env.LLM_MAX_QUEUED,
        queueTimeoutMs: env.LLM_QUEUE_TIMEOUT_MS,
      }),
    },
  ];
  for (const spec of cloudSpecs(env)) {
    const backend = new OpenAiClient({
      baseUrl: spec.baseUrl,
      apiKey: spec.apiKey,
      model: spec.model,
      versionedBase: true,
      extraBody: spec.extraBody,
      timeoutMs: env.LLM_FALLBACK_TIMEOUT_MS,
      temperature: env.LLM_TEMPERATURE,
      numPredict: env.LLM_MAX_TOKENS,
    });
    const client: LlmClient = new QueuedLlm(stripThinking(backend), {
      maxConcurrent: env.LLM_FALLBACK_MAX_CONCURRENT,
      maxQueued: env.LLM_MAX_QUEUED,
      queueTimeoutMs: env.LLM_QUEUE_TIMEOUT_MS,
    });
    links.push({ info: { id: spec.id, name: spec.name, model: spec.model, cloud: true }, client });
  }
  return new FallbackLlm(links, { primaryRetryMs: env.LLM_PRIMARY_RETRY_MS });
}
