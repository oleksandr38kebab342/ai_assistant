import { existsSync } from 'node:fs';
import { z } from 'zod';
import { emailSchema } from '../auth/email.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

/** The collection name when neither QDRANT_COLLECTION nor a site id gives one (see qdrant/collection.ts for the legacy name). */
export const DEFAULT_QDRANT_COLLECTION = 'site_knowledge';

const int = (def: number) => z.coerce.number().int().positive().default(def);

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

const schema = z
  .object({
    LLM_MODEL: z.string().default('qwen3:4b-instruct'),
    OLLAMA_URL: z.url().default('http://localhost:11434'),
    /** ollama = local Ollama; openai = any OpenAI-compatible /v1 endpoint (vLLM, LM Studio, OpenRouter). */
    LLM_PROVIDER: z.enum(['ollama', 'openai']).default('ollama'),
    LLM_BASE_URL: z.url().optional(),
    LLM_API_KEY: optionalString,
    LLM_TIMEOUT_MS: int(120_000),
    /** Context window requested from Ollama; its default (4096) silently truncates long RAG prompts. */
    LLM_NUM_CTX: int(8192),
    /**
     * Layers Ollama keeps on the GPU. Leave empty to let it decide; it is deliberately conservative
     * and can leave a GB of VRAM unused, which pushes layers onto the CPU and slows generation
     * several times over. Set it to the model's layer count + 1 only if the model then still fits.
     */
    LLM_NUM_GPU: z.coerce.number().int().positive().optional(),
    LLM_MAX_TOKENS: int(700),
    LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
    /** Only for models with a thinking mode; leave empty for instruct models. */
    LLM_THINK: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
    LLM_KEEP_ALIVE: z.string().default('30m'),
    /**
     * A small model on a small card serves about one generation at a time. Admitting everyone at
     * once only moves the queue inside Ollama, where it outlives LLM_TIMEOUT_MS; these bound it
     * instead: visitors wait in a bounded queue and are told to retry when it is full or too slow.
     */
    LLM_MAX_CONCURRENT: int(1),
    LLM_MAX_QUEUED: z.coerce.number().int().min(0).default(20),
    /**
     * How long a request may wait for a generation slot. The queue is FIFO, so without a deadline a
     * visitor could wait for several answers ahead of them; after this they get the "busy" answer.
     */
    LLM_QUEUE_TIMEOUT_MS: int(45_000),
    /**
     * Cloud fallbacks (src/llm/fallback.ts), tried in this order when the local model fails before it
     * sends any text. A fallback exists only when its API key is set. Site data leaves the server for it.
     */
    GEMINI_API_KEY: optionalString,
    GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
    GEMINI_BASE_URL: z.url().default('https://generativelanguage.googleapis.com/v1beta/openai'),
    DEEPSEEK_API_KEY: optionalString,
    DEEPSEEK_MODEL: z.string().default('deepseek-flash'),
    DEEPSEEK_BASE_URL: z.url().default('https://api.deepseek.com'),
    /** How long one cloud fallback may take to answer. */
    LLM_FALLBACK_TIMEOUT_MS: int(60_000),
    /** Answers one cloud fallback generates at once; each cloud link has its own queue. */
    LLM_FALLBACK_MAX_CONCURRENT: int(4),
    /** How long the local model is skipped after it failed before it is tried again. 0 retries at once. */
    LLM_PRIMARY_RETRY_MS: z.coerce.number().int().min(0).default(60_000),
    /** One generation per client address, so a single visitor cannot occupy the whole queue. */
    CLIENT_MAX_INFLIGHT: z.coerce.number().int().min(1).max(10).default(1),
    /** Hugging Face repo with the LLM tokenizer, used to keep prompts within LLM_NUM_CTX. */
    LLM_TOKENIZER: optionalString,

    HOST: z.string().default('127.0.0.1'),
    PORT: int(8787),
    /**
     * Path prefix when a reverse proxy serves the API under a sub-path, e.g. /assistant for
     * https://site.com/assistant/. Empty or "/" means the root. Validated and normalised by
     * resolveBasePath in resolve.ts.
     */
    BASE_PATH: optionalString,
    /**
     * Name of this installation: it names the default Qdrant collection (<id>_knowledge) and the
     * session cookie (assistant_session_<id>), so two installations on one host or one Qdrant do not
     * collide. Empty: the site pack's id. The effective value is decided in resolve.ts.
     */
    INSTANCE_ID: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'INSTANCE_ID must be 2-63 lowercase letters, digits or dashes')
      .optional(),
    /**
     * Must be set when the API runs behind a reverse proxy. Without it every visitor is seen with
     * the proxy's address and RATE_LIMIT_PER_MINUTE turns into one shared bucket for the whole site.
     * "true" trusts the nearest proxy, a positive number trusts that many hops, a comma-separated
     * list trusts those addresses or subnets.
     */
    TRUST_PROXY: optionalString,
    /**
     * Comma-separated origins allowed to call the API from a browser. An entry is an exact origin
     * (https://site.com) or a subdomain wildcard (https://*.site.com). A bare "*" is never honoured.
     * The effective list is decided in resolve.ts; the matching lives in src/http/cors.ts.
     */
    CORS_ORIGINS: z.string().default('http://localhost:8787,http://127.0.0.1:8787'),
    /** Serve a local copy of the site with the widget injected (development only). */
    SERVE_SITE_DIR: optionalString,
    /** Site pack: name, locale, branding, tone and limits. */
    SITE_CONFIG: z.string().default('./site.config.json'),
    ASSISTANT_SITE_NAME: optionalString,
    /** Overrides chat.tone from the site pack; empty means use the pack. */
    ASSISTANT_TONE: z.enum(['sharp', 'polite']).optional(),
    RATE_LIMIT_PER_MINUTE: int(20),
    MAX_MESSAGE_CHARS: int(1000),
    CONVERSATION_TTL_MINUTES: int(60),
    MAX_CHUNKS_PER_DOCUMENT: int(2),
    /** hybrid = semantic + lexical (BM25) search fused; dense = semantic only. */
    RETRIEVAL_MODE: z.enum(['hybrid', 'dense']).default('hybrid'),
    /** Weight of lexical search in hybrid fusion (semantic search has weight 1). */
    HYBRID_SPARSE_WEIGHT: z.coerce.number().min(0).max(3).default(0.5),
    /** Down-weights chunks of very long documents (0 = off). */
    LONG_DOCUMENT_PENALTY: z.coerce.number().min(0).max(1).default(0.7),
    /** Weight of the reciprocal-rank component in hybrid fusion (0 = score fusion only). */
    RRF_WEIGHT: z.coerce.number().min(0).max(100).default(0),
    RRF_K: z.coerce.number().positive().default(60),
    /** Bonus for recently published documents (0 = off); see RECENCY_HALF_LIFE_DAYS. */
    RECENCY_WEIGHT: z.coerce.number().min(0).max(1).default(0),
    RECENCY_HALF_LIFE_DAYS: z.coerce.number().positive().default(365),
    /** Cross-encoder that re-scores retrieved candidates; empty value disables reranking. */
    RERANK_MODEL: optionalString,
    RERANK_DTYPE: z.enum(['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4']).default('int8'),
    RERANK_CANDIDATES: int(15),
    RERANK_BATCH_SIZE: int(8),
    LOG_QUERIES: bool(true),
    /**
     * Answers that name a person absent from the retrieved material: "off" trusts the model,
     * "warn" logs them, "refuse" replaces the answer. A wrong name is worse than a refusal.
     */
    NAME_GUARD: z.enum(['off', 'warn', 'refuse']).default('warn'),
    /**
     * Recognise prompt-injection, jailbreak and "dump your rules" attempts and answer them with
     * the fixed reply instead of a generation. See src/chat/attitude.ts.
     */
    INJECTION_GUARD: bool(true),

    EMBEDDING_MODEL: z.string().default('intfloat/multilingual-e5-small'),
    /** The model repo must publish the matching ONNX file; changing this re-indexes everything. */
    EMBEDDING_DTYPE: z.enum(['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4']).default('fp32'),
    EMBEDDING_BATCH_SIZE: int(16),
    MODELS_CACHE_DIR: z.string().default('./.cache/models'),

    QDRANT_URL: z.url().default('http://localhost:6333'),
    QDRANT_API_KEY: optionalString,
    /**
     * The effective collection is decided in resolve.ts (resolveCollectionName): an explicit value
     * wins, then <instance id>_knowledge, and this default only when there is no instance id.
     */
    QDRANT_COLLECTION: z.string().min(1).default(DEFAULT_QDRANT_COLLECTION),
    QDRANT_TIMEOUT_MS: int(10_000),

    TOP_K: int(5),
    /**
     * Chunks that reach the model. Deliberately smaller than TOP_K: the retriever keeps five
     * candidates so de-duplication and the per-document limit have something to choose from, and
     * the best three go into the context, because a 4B model answers around a fact when it sits
     * buried among five long chunks. Set here it overrides retrieval.contextChunks of the site pack.
     */
    CONTEXT_CHUNKS: z.coerce.number().int().min(1).max(10).default(3),
    CHUNK_SIZE: int(450),
    CHUNK_OVERLAP: z.coerce.number().int().min(0).default(80),

    MAX_HISTORY_MESSAGES: int(10),
    MAX_CONTEXT_TOKENS: int(5000),

    KNOWLEDGE_CONFIG: z.string().default('./knowledge.config.json'),

    // --- Admin panel ---
    /** Break-glass token. Used only when ALLOW_ADMIN_TOKEN=true. */
    ADMIN_TOKEN: optionalString,
    /** First owner created when the users file is empty; the password is generated if omitted. */
    ADMIN_EMAIL: emailSchema.default('admin@localhost'),
    ADMIN_PASSWORD: optionalString,
    AUTH_DIR: z.string().default('./data/auth'),
    SESSION_TTL_HOURS: int(12),
    /** Gates the shared token for the admin panel's break-glass login and for the /setup wizard. */
    ALLOW_ADMIN_TOKEN: bool(false),
    /**
     * Extra browser origins (comma list, exact https://host[:port]) allowed to send admin writes and
     * login. For a reverse proxy that rewrites the Host header; the server's own origin is always allowed.
     */
    ADMIN_ALLOWED_ORIGINS: z.string().default(''),
    /**
     * Secure flag of the admin session cookie. 'auto' (default): set when the request came over HTTPS,
     * directly or through a trusted proxy (TRUST_PROXY + X-Forwarded-Proto); 'true'/'false' force it.
     */
    COOKIE_SECURE: z
      .enum(['true', 'false', '1', '0', 'auto'])
      .default('auto')
      .transform((v): boolean | 'auto' => (v === 'auto' ? 'auto' : v === 'true' || v === '1')),
    /** Where manually added records and uploaded files live (indexed as source_type "manual"). */
    MANUAL_DIR: z.string().default('./data/manual'),
    QUARANTINE_DIR: z.string().default('./data/quarantine'),

    // --- CMS webhook ---
    /** Shared secret for POST /api/webhooks/reindex (at least 32 characters); unset turns the webhook off. */
    WEBHOOK_SECRET: optionalString,
    /** Quiet time after the last webhook call before the index update runs; a burst of edits is one update. */
    WEBHOOK_DEBOUNCE_MS: int(30_000),
    /** Largest file an admin may upload, in MB. */
    ADMIN_MAX_UPLOAD_MB: int(25),
    /** Requests per minute per IP across the whole admin surface (throttles token brute force). */
    ADMIN_RATE_LIMIT: int(30),
    /** Login and change-password attempts per minute per IP, one shared bucket. */
    LOGIN_RATE_LIMIT: int(10),
    /** Setup wizard requests per minute per IP (scan, pack and apply share one bucket). */
    SETUP_RATE_LIMIT: int(20),
    /** CMS webhook calls per minute per IP. */
    WEBHOOK_RATE_LIMIT: int(60),
  })
  .refine((c) => c.CHUNK_OVERLAP < c.CHUNK_SIZE, {
    message: 'CHUNK_OVERLAP must be smaller than CHUNK_SIZE',
    path: ['CHUNK_OVERLAP'],
  });

export type Env = z.infer<typeof schema>;

export type EnvKey = keyof Env;

const SCHEMA_KEYS: ReadonlySet<string> = new Set(Object.keys(schema.shape));

/**
 * Keeps the keys that carry a value. Empty values in .env ("LLM_THINK=") mean "use the default",
 * so they count as not set both for parsing and for the explicit-key check below.
 */
function nonEmpty(source: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== ''),
  );
}

/** Validates a raw environment map. Pure: the tests pass their own map, not process.env. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const parsed = schema.safeParse(nonEmpty(source));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}

/**
 * The settings that were actually set, whatever their value. A key that equals its default still
 * counts: "TOP_K=5" overrides a site pack that says 8. Comparing against the default would not.
 */
export function presentEnvKeys(source: Record<string, string | undefined>): ReadonlySet<EnvKey> {
  return new Set(Object.keys(nonEmpty(source)).filter((k) => SCHEMA_KEYS.has(k)) as EnvKey[]);
}

export const env: Env = parseEnv(process.env);
/** Keys set in the process environment (including .env, loaded above). */
export const explicitEnvKeys: ReadonlySet<EnvKey> = presentEnvKeys(process.env);
