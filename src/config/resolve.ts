import { join } from 'node:path';
import { sessionCookieName } from '../auth/session.js';
import { languagePolicy } from '../chat/language.js';
import { primaryLanguage } from '../locale/index.js';
import type { SiteConfig } from '../site/config.js';
import type { Env, EnvKey } from './env.js';
import type { IndexingConfig, KnowledgeConfig } from './knowledge.js';

/**
 * The rule for every setting that either a site pack or an env key can set:
 *
 *   - the key is set in the environment  -> the env value wins, even if it equals the default;
 *   - otherwise                          -> the site pack wins (or the env default when there is no pack).
 *
 * Knowledge config (knowledge.config.json) decides only what gets indexed. It never supplies a storage
 * path: manualDir and quarantineDir are environment settings, so a rewritten knowledge file cannot move
 * the folder the admin panel writes to.
 */
function pick<T>(explicit: ReadonlySet<EnvKey>, key: EnvKey, fromEnv: T, fromSite: T): T {
  return explicit.has(key) ? fromEnv : fromSite;
}

/** Requests per minute per client address, one row per surface. The one place limits are decided. */
interface RateLimits {
  chat: number;
  login: number;
  admin: number;
  setup: number;
  webhook: number;
}

/**
 * Slice for the public HTTP surface: rate limits, message size, browser origins, the public name and
 * the proxy and static-site settings that buildApp needs. Built by one rule in one place, so the
 * composition root and the app cannot disagree about it.
 */
export interface HttpConfig {
  rateLimits: RateLimits;
  maxMessageChars: number;
  corsOrigins: string[];
  /** Generations one client address may hold at once. */
  maxInFlightPerClient: number;
  /** Name served by /api/ai/site and used in the chat prompt. Undefined only without a site pack. */
  siteName: string | undefined;
  /** Raw TRUST_PROXY; app.ts turns it into the Fastify setting. */
  trustProxy: string | undefined;
  /** Whether chat questions are written to the log. */
  logQueries: boolean;
  /** Static site folder served next to the API. Undefined disables it. */
  serveSiteDir: string | undefined;
  /** Path prefix the proxy serves the API under ('' for the root); see resolveBasePath. */
  basePath: string;
}

/**
 * Slice for the admin panel and the setup wizard: the token gate and the limits. The token is
 * usable only when `allowToken` is on; switching that one flag off closes it on every surface.
 */
export interface AdminConfig {
  token: string | undefined;
  allowToken: boolean;
  maxUploadMb: number;
  /** Extra exact origins allowed to send admin writes and login (ADMIN_ALLOWED_ORIGINS, parsed). */
  allowedOrigins: string[];
}

/**
 * Slice for files on disk. The server, the admin panel, the wizard and both CLIs take these values
 * from here, so they cannot point the same data at different directories.
 */
export interface StorageConfig {
  /** Manual records and uploads. The admin panel writes here; a full index reads here. */
  manualDir: string;
  /** Chat questions the assistant could not answer. */
  questionsDir: string;
  /** Review queue for suspicious documents. */
  quarantineDir: string;
  authDir: string;
  siteConfig: string;
  knowledgeConfig: string;
}

/**
 * Every value the composition root needs, already decided. Nothing downstream reads the raw
 * sources for these again; the rule for each field is written next to it.
 */
interface ResolvedConfig {
  provider: Env['LLM_PROVIDER'];
  /** One name for the chat and the widget: ASSISTANT_SITE_NAME when set, else site.name. */
  siteName: string;
  chat: {
    tone: SiteConfig['chat']['tone'];
    locale: string;
    /** Languages the assistant may answer in: the site language first, then the extra languages or English. */
    languages: string[];
    maxWords: number;
    topics: string[];
    requireTopic: boolean;
    topicFromData: SiteConfig['chat']['topicFromData'];
    rewriteQueries: boolean;
    extractLists: boolean;
    maxContextTokens: number;
    numCtx: number;
    maxAnswerTokens: number;
    nameGuard: Env['NAME_GUARD'];
    injectionGuard: boolean;
  };
  retrieval: {
    topK: number;
    contextChunks: number;
    mode: 'hybrid' | 'dense';
  };
  /** The installation name (INSTANCE_ID, else the site pack id); undefined only without a site pack. */
  instanceId: string | undefined;
  /** The Qdrant collection the server reads and the CLI writes; see resolveCollectionName. */
  qdrantCollection: string;
  http: HttpConfig;
  admin: AdminConfig;
  storage: StorageConfig;
  history: {
    maxMessages: number;
    ttlMs: number;
  };
  auth: {
    adminEmail: string;
    adminPassword: string | undefined;
    sessionTtlHours: number;
    secureCookie: boolean | 'auto';
    /** Session cookie name, per instance: assistant_session_<id>, or assistant_session without an id. */
    cookieName: string;
    /** Cookie Path: the base path, so the cookie travels only with the API under the sub-path. */
    cookiePath: string;
  };
  indexing: {
    chunkSize: number;
    chunkOverlap: number;
    sectionTypes: KnowledgeConfig['sectionTypes'];
    html: KnowledgeConfig['html'];
    pdfMaxPages: number;
    ocr: KnowledgeConfig['documents']['ocr'] | undefined;
  };
}

/** The name the site is known by: an explicit ASSISTANT_SITE_NAME, else the site pack. */
function resolveSiteName(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): string | undefined {
  return pick(explicit, 'ASSISTANT_SITE_NAME', env.ASSISTANT_SITE_NAME, site?.name);
}

/** The installation name: an explicit INSTANCE_ID, else the site pack's id. */
export function resolveInstanceId(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): string | undefined {
  return pick(explicit, 'INSTANCE_ID', env.INSTANCE_ID, site?.id);
}

/**
 * The Qdrant collection. An explicit QDRANT_COLLECTION wins, even when it equals the legacy default
 * ("site_knowledge"), so an installation that was indexed under that name keeps reading it. Otherwise
 * the collection follows the instance id. Without any site pack or instance id, the legacy default.
 */
export function resolveCollectionName(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): string {
  if (explicit.has('QDRANT_COLLECTION')) return env.QDRANT_COLLECTION;
  const instanceId = resolveInstanceId(env, site, explicit);
  return instanceId ? `${instanceId}_knowledge` : env.QDRANT_COLLECTION;
}

const BASE_PATH_PATTERN = /^(\/[A-Za-z0-9._~-]+)+$/;

/**
 * The public path prefix of the API ("/assistant"). Unset or "/" means the root: ''. A missing leading
 * slash is added and one trailing slash is dropped. Anything else that is not a plain path throws, so
 * a typo stops the server at startup instead of serving under a path nobody expects.
 */
export function resolveBasePath(raw: string | undefined): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '/') return '';
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const normal = withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash;
  if (!BASE_PATH_PATTERN.test(normal)) {
    throw new Error(`BASE_PATH "${raw}" is not a plain path. Use letters, digits, ".", "_", "~" or "-" per segment, e.g. /assistant.`);
  }
  return normal;
}

/**
 * CORS: an explicit CORS_ORIGINS replaces the list. Otherwise the site pack's origins apply. The
 * local development origins (the env default) apply only when neither is set, so a site pack can
 * drop localhost by naming its real origin.
 */
function resolveCors(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): string[] {
  const fromEnv = env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  const fromSite = [...new Set(site?.widget.allowedOrigins ?? [])];
  return explicit.has('CORS_ORIGINS') || fromSite.length === 0 ? fromEnv : fromSite;
}

/** The HTTP slice. A site pack, when present, supplies the limits and origins unless env sets the key. */
export function resolveHttp(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): HttpConfig {
  return {
    rateLimits: {
      chat: pick(explicit, 'RATE_LIMIT_PER_MINUTE', env.RATE_LIMIT_PER_MINUTE, site?.limits.requestsPerMinute ?? env.RATE_LIMIT_PER_MINUTE),
      login: env.LOGIN_RATE_LIMIT,
      admin: env.ADMIN_RATE_LIMIT,
      setup: env.SETUP_RATE_LIMIT,
      webhook: env.WEBHOOK_RATE_LIMIT,
    },
    maxMessageChars: pick(explicit, 'MAX_MESSAGE_CHARS', env.MAX_MESSAGE_CHARS, site?.limits.maxMessageChars ?? env.MAX_MESSAGE_CHARS),
    corsOrigins: resolveCors(env, site, explicit),
    maxInFlightPerClient: env.CLIENT_MAX_INFLIGHT,
    siteName: resolveSiteName(env, site, explicit),
    trustProxy: env.TRUST_PROXY,
    logQueries: env.LOG_QUERIES,
    serveSiteDir: env.SERVE_SITE_DIR,
    basePath: resolveBasePath(env.BASE_PATH),
  };
}

/**
 * ADMIN_ALLOWED_ORIGINS: a comma list of exact origins. Each entry is trimmed and one trailing "/" is
 * dropped; an entry that is not exactly an origin (scheme, host and optional port) refuses the start.
 */
function parseAllowedOrigins(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim().replace(/\/$/, ''))
    .filter((entry) => entry !== '')
    .map((entry) => {
      let origin: string | undefined;
      try {
        origin = new URL(entry).origin;
      } catch {
        origin = undefined;
      }
      if (origin !== entry) throw new Error(`ADMIN_ALLOWED_ORIGINS: "${entry}" is not an origin`);
      return entry;
    });
}

/** The admin slice: the token gate, the upload limit and the extra origins, straight from the env. */
export function resolveAdmin(env: Env): AdminConfig {
  return {
    token: env.ADMIN_TOKEN,
    allowToken: env.ALLOW_ADMIN_TOKEN,
    maxUploadMb: env.ADMIN_MAX_UPLOAD_MB,
    allowedOrigins: parseAllowedOrigins(env.ADMIN_ALLOWED_ORIGINS),
  };
}

/**
 * The storage slice, read from the environment only (MANUAL_DIR and QUARANTINE_DIR have their defaults
 * there). Knowledge config does not take part: it has no storage fields, so the admin panel, the
 * wizard, the server and both CLIs always agree on the folders, whatever knowledge.config.json says.
 */
export function resolveStorage(env: Env): StorageConfig {
  return {
    manualDir: env.MANUAL_DIR,
    questionsDir: join(env.MANUAL_DIR, 'questions'),
    quarantineDir: env.QUARANTINE_DIR,
    authDir: env.AUTH_DIR,
    siteConfig: env.SITE_CONFIG,
    knowledgeConfig: env.KNOWLEDGE_CONFIG,
  };
}

/**
 * The indexing config as the loaders must see it: its manualDir is the resolved one, the directory
 * the admin panel writes to. Without this a full index could read a different folder than the panel.
 *
 * The default document language comes from the site pack's locale when one is given: the site pack's
 * language is the one source for it. Without a site pack, knowledge.defaultLanguage applies.
 */
export function indexingConfig(knowledge: KnowledgeConfig, storage: Pick<StorageConfig, 'manualDir'>, siteLocale?: string): IndexingConfig {
  const defaultLanguage = siteLocale === undefined ? knowledge.defaultLanguage : primaryLanguage(siteLocale);
  return { ...knowledge, defaultLanguage, manualDir: storage.manualDir };
}

export function resolveConfig(
  env: Env,
  site: SiteConfig,
  knowledge: KnowledgeConfig,
  explicit: ReadonlySet<EnvKey>,
): ResolvedConfig {
  const instanceId = resolveInstanceId(env, site, explicit);
  const http = resolveHttp(env, site, explicit);
  return {
    instanceId,
    qdrantCollection: resolveCollectionName(env, site, explicit),
    provider: env.LLM_PROVIDER,
    siteName: resolveSiteName(env, site, explicit) ?? site.name,
    chat: {
      tone: pick(explicit, 'ASSISTANT_TONE', env.ASSISTANT_TONE ?? site.chat.tone, site.chat.tone),
      locale: site.locale,
      languages: languagePolicy(site.locale, site.languages).languages,
      maxWords: site.chat.maxWords,
      topics: site.chat.topics,
      requireTopic: site.chat.requireTopic,
      topicFromData: site.chat.topicFromData,
      rewriteQueries: site.chat.rewriteQueries,
      extractLists: site.chat.extractLists,
      maxContextTokens: env.MAX_CONTEXT_TOKENS,
      numCtx: env.LLM_NUM_CTX,
      maxAnswerTokens: env.LLM_MAX_TOKENS,
      nameGuard: env.NAME_GUARD,
      injectionGuard: env.INJECTION_GUARD,
    },
    retrieval: {
      topK: pick(explicit, 'TOP_K', env.TOP_K, site.retrieval.topK),
      contextChunks: pick(explicit, 'CONTEXT_CHUNKS', env.CONTEXT_CHUNKS, site.retrieval.contextChunks),
      mode: pick(explicit, 'RETRIEVAL_MODE', env.RETRIEVAL_MODE, site.retrieval.hybrid ? 'hybrid' : 'dense'),
    },
    http,
    admin: resolveAdmin(env),
    storage: resolveStorage(env),
    history: {
      maxMessages: env.MAX_HISTORY_MESSAGES,
      ttlMs: env.CONVERSATION_TTL_MINUTES * 60_000,
    },
    auth: {
      adminEmail: env.ADMIN_EMAIL,
      adminPassword: env.ADMIN_PASSWORD,
      sessionTtlHours: env.SESSION_TTL_HOURS,
      secureCookie: env.COOKIE_SECURE,
      cookieName: sessionCookieName(instanceId),
      cookiePath: http.basePath || '/',
    },
    indexing: {
      chunkSize: env.CHUNK_SIZE,
      chunkOverlap: env.CHUNK_OVERLAP,
      sectionTypes: knowledge.sectionTypes,
      html: knowledge.html,
      pdfMaxPages: knowledge.documents.maxPages,
      ocr: knowledge.documents.ocr.enabled ? knowledge.documents.ocr : undefined,
    },
  };
}

/**
 * The keys the environment sets that override a site-pack value which differs from it. A key set
 * to the same value as the pack hides nothing and is not reported; a key that is not set is not
 * reported either. Without this, a later edit of site.config.json to such a key is silently ignored
 * (in Docker too, where env_file loads the same .env). Pure: the server logs what it returns.
 */
export function describeOverrides(env: Env, site: SiteConfig | undefined, explicit: ReadonlySet<EnvKey>): string[] {
  if (!site) return [];
  const envOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean).join(',');
  const siteOrigins = [...new Set(site.widget.allowedOrigins)].join(',');
  const candidates: { key: EnvKey; fromEnv: string | undefined; fromSite: string | undefined }[] = [
    { key: 'ASSISTANT_SITE_NAME', fromEnv: env.ASSISTANT_SITE_NAME, fromSite: site.name },
    { key: 'ASSISTANT_TONE', fromEnv: env.ASSISTANT_TONE, fromSite: site.chat.tone },
    { key: 'RATE_LIMIT_PER_MINUTE', fromEnv: String(env.RATE_LIMIT_PER_MINUTE), fromSite: String(site.limits.requestsPerMinute) },
    { key: 'MAX_MESSAGE_CHARS', fromEnv: String(env.MAX_MESSAGE_CHARS), fromSite: String(site.limits.maxMessageChars) },
    // An empty site list never applies (resolveCors), so it cannot be overridden.
    { key: 'CORS_ORIGINS', fromEnv: envOrigins, fromSite: siteOrigins || undefined },
    { key: 'TOP_K', fromEnv: String(env.TOP_K), fromSite: String(site.retrieval.topK) },
    { key: 'CONTEXT_CHUNKS', fromEnv: String(env.CONTEXT_CHUNKS), fromSite: String(site.retrieval.contextChunks) },
    { key: 'RETRIEVAL_MODE', fromEnv: env.RETRIEVAL_MODE, fromSite: site.retrieval.hybrid ? 'hybrid' : 'dense' },
  ];
  return candidates.flatMap(({ key, fromEnv, fromSite }) =>
    explicit.has(key) && fromEnv !== undefined && fromSite !== undefined && fromEnv !== fromSite
      ? [
          `${key}: environment value ${JSON.stringify(fromEnv)} overrides site pack value ${JSON.stringify(fromSite)}; ` +
            'the site pack value is ignored. Remove the key from .env to follow site.config.json.',
        ]
      : [],
  );
}

/**
 * A token is weak when it is short, uses few different characters, or is only digits. Such
 * values are the first ones a wordlist or a brute-force run tries.
 *
 * A repeated-block check belongs here by rights, but a block of at most 8 characters cannot
 * hold the 10 different characters the check above already demands, so it never decided
 * anything.
 */
export function isWeakToken(token: string): boolean {
  if (token.length < 32) return true;
  if (new Set(token).size < 10) return true;
  return /^[0-9]+$/.test(token);
}
