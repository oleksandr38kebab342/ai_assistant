import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController, type FastifyInstance, type preHandlerHookHandler } from 'fastify';
import { registerAdminRoutes, type AdminDeps } from './admin/controller.js';
import { registerAuthRoutes, type AuthDeps } from './auth/routes.js';
import type { AccessPolicy } from './auth/policy.js';
import { registerSetupRoutes, setupClosedFile } from './setup/routes.js';
import { MIN_WEBHOOK_SECRET, registerWebhookRoutes, type ReindexScheduler } from './knowledge/webhook.js';
import { registerChatRoutes } from './chat/controller.js';
import type { ChatService } from './chat/service.js';
import type { AdminConfig, HttpConfig, StorageConfig } from './config/resolve.js';
import { compileOrigins } from './http/cors.js';
import { detectLanguage, languagePolicy } from './chat/language.js';
import { toApiError } from './http/errors.js';
import { DEFAULT_LANGUAGE, format, getLocale } from './locale/index.js';
import { registerSiteRoutes } from './http/site.js';
import type { LlmClient } from './llm/types.js';
import type { LlmChain } from './llm/events.js';
import type { KnowledgeRepository } from './qdrant/repository.js';
import { registerSearchRoutes } from './rag/controller.js';
import type { Retriever } from './rag/retrieval.js';
import type { SiteConfig } from './site/config.js';
import { requestedLang, resolveUiLanguage, uiTexts } from './site/ui.js';

interface AppDeps {
  /** Public HTTP slice: limits, origins, proxy and the static site. */
  http: HttpConfig;
  /** Token gate and limits for the admin panel and the setup wizard. */
  adminConfig: AdminConfig;
  /** Files on disk for the admin panel, the wizard and the quarantine. */
  storage: StorageConfig;
  retriever: Retriever;
  chat: ChatService;
  llm: LlmClient;
  /** The same client when it is the fallback chain: its status goes to the admin overview. */
  chain?: LlmChain;
  repository: KnowledgeRepository;
  /** Admin panel: live indexing of manual records and uploads. Omit to disable the admin routes. */
  admin?: Omit<AdminDeps, 'config' | 'storage' | 'policy' | 'limit' | 'statusRateLimit'>;
  /** CMS webhook that queues an index update; not registered without a secret. */
  webhook?: { secret: string | undefined; scheduler: ReindexScheduler };
  /** Password users and sessions for the admin panel. */
  auth?: AuthDeps;
  /** Public site pack metadata (branding, locale, widget limits). */
  site?: SiteConfig;
  logger?: boolean;
}

/**
 * Rate limiting counts per client address, so behind a proxy the real address has to be taken from
 * X-Forwarded-For. Trusting it is opt-in: a client can forge the header when nothing strips it.
 */
function parseTrustProxy(
  value: string | undefined,
): boolean | string[] | ((address: string, hop: number) => boolean) {
  if (!value || value === 'false') return false;
  // "true" means the nearest proxy, as the env docs say. Fastify's own `true` trusts every hop and takes
  // the leftmost X-Forwarded-For entry, which the client writes: each guess could pick a fresh bucket.
  if (value === 'true') return (_address, hop) => hop < 1;
  const hops = Number(value);
  // A hop count trusts the N nearest proxies; hop 0 is the immediate peer.
  if (Number.isInteger(hops) && hops > 0) return (_address, hop) => hop < hops;
  return value.split(',').map((v) => v.trim()).filter(Boolean);
}

// Health is unauthenticated and polled by monitoring: the result is cached so that a flood of
// requests cannot amplify into one Ollama request plus one Qdrant count each.
const HEALTH_CACHE_MS = 5_000;

/**
 * Removes the base path a reverse proxy may have left in front of the API. A URL without the prefix
 * passes unchanged, so the API works both when the proxy strips the prefix and when it forwards it.
 * "/assistant" becomes "/", "/assistant?x=1" becomes "/?x=1", and "/assistantx/..." is not touched.
 */
export function stripBasePath(url: string, basePath: string): string {
  if (!basePath) return url;
  if (url === basePath) return '/';
  if (url.startsWith(`${basePath}/`) || url.startsWith(`${basePath}?`)) {
    const rest = url.slice(basePath.length);
    return rest.startsWith('?') ? `/${rest}` : rest;
  }
  return url;
}

/** Setup job poll: the page asks every two seconds, so this is its own route limit, not the setup bucket. */
const SETUP_JOB_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
const SHARED_WINDOW_MS = 60_000;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const http = deps.http;
  const site = deps.site;
  const siteRate = http.rateLimits.chat;
  const maxChars = http.maxMessageChars;
  const originMatcher = compileOrigins(http.corsOrigins);
  const rewriteUrl = http.basePath ? (req: { url?: string }) => stripBasePath(req.url ?? '/', http.basePath) : undefined;
  // Error texts for visitors come from the site's locale bundle; the default when there is no site pack.
  const siteLocale = site?.locale ?? DEFAULT_LANGUAGE;
  const app = Fastify({
    logger: deps.logger ?? { level: 'info' },
    bodyLimit: 16 * 1024,
    genReqId: () => randomUUID(),
    trustProxy: parseTrustProxy(http.trustProxy),
    ...(rewriteUrl ? { rewriteUrl } : {}),
    // Per-request access logs are replaced by one structured line per chat/search turn.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: 'request_id' }),
  });
  for (const warning of originMatcher.warnings) app.log.warn(warning);

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Only a browser sends an Origin header; same-origin pages and curl send none and get no CORS headers.
  await app.register(cors, {
    origin: (origin, callback) => callback(null, !origin ? false : originMatcher.matches(origin)),
    methods: ['GET', 'POST'],
  });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: 'rate_limited',
      message: format(getLocale(siteLocale).errors.rate_limited, { seconds: Math.ceil(context.ttl / 1000) }),
    }),
  });

  // An error answers in the visitor's language when the request carries their question, as the chat does.
  const policy = languagePolicy(siteLocale, site?.languages ?? []);
  const languageOf = (body: unknown): string => {
    const message = (body as { message?: unknown } | undefined)?.message;
    return typeof message === 'string' && message.trim() ? detectLanguage(message, policy) : siteLocale;
  };

  app.setErrorHandler((error, request, reply) => {
    const language = languageOf(request.body);
    // Fastify's own client errors (malformed JSON, body too large, …): its wording is for developers.
    const fastifyStatus = (error as { statusCode?: number }).statusCode;
    if (fastifyStatus && fastifyStatus < 500) {
      const code = (error as { code?: string }).code ?? '';
      // A plugin's own client error (the rate limit) already carries its code and a visitor-facing text.
      if (!code.startsWith('FST_')) {
        const own = error as { error?: unknown; message?: string };
        return reply.code(fastifyStatus).send({ error: typeof own.error === 'string' ? own.error : 'invalid_request', message: own.message });
      }
      const errors = getLocale(language).errors;
      const message = code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? errors.body_too_large : errors.invalid_request;
      return reply.code(fastifyStatus).send({ error: 'invalid_request', message });
    }
    const { status, body } = toApiError(error, language);
    // Turning a visitor away because the model is saturated is load shedding working as intended,
    // not a fault: logging it as an error with a stack would bury real failures under load.
    if (body.error === 'llm_busy') request.log.warn({ event: 'load_shed', error: body.error });
    else if (status >= 500) request.log.error({ err: error, event: 'request_error' });
    return reply.code(status).send(body);
  });

  // The one access rule, built once from the admin slice and the password users; every surface gets this object.
  const accessPolicy: AccessPolicy = {
    auth: deps.auth,
    token: deps.adminConfig.token,
    allowToken: deps.adminConfig.allowToken,
    allowedOrigins: deps.adminConfig.allowedOrigins,
  };
  // A shared bucket: one limiter per surface, created once and used by every route of that surface, so the
  // routes count against the same number. The plugin keeps a separate store per limiter, so surfaces do not mix.
  const sharedLimit = (max: number): preHandlerHookHandler => {
    const limiter = app.createRateLimit({ max, timeWindow: SHARED_WINDOW_MS });
    return async (request, reply) => {
      // The plugin's isAllowed only means "not on the allow list"; the verdict is isExceeded.
      const result = await limiter(request);
      if (result.isAllowed || !result.isExceeded) return;
      reply.header('retry-after', String(result.ttlInSeconds));
      return reply.code(429).send({
        error: 'rate_limited',
        message: format(getLocale(siteLocale).errors.rate_limited, { seconds: Math.ceil(result.ttl / 1000) }),
      });
    };
  };

  const limit = { max: siteRate, timeWindow: '1 minute' };
  // Monitoring polls health far more often than a visitor asks questions, but not without bound.
  const healthLimit = { max: Math.max(60, siteRate), timeWindow: '1 minute' };
  registerSearchRoutes(app, deps.retriever, maxChars, limit, { policy: accessPolicy });

  // The same name the chat prompt uses; the widget title falls back to it.
  const publicName = site ? (http.siteName ?? site.name) : undefined;
  // Public metadata for the widget: no secrets, only what the page may show.
  if (site) {
    // ?lang= picks the UI language when the site allows it; the texts come from the locale bundles.
    app.get('/api/ai/site', { config: { rateLimit: healthLimit } }, async (request) => {
      const language = resolveUiLanguage(site, requestedLang(request.query));
      const ui = uiTexts(site, language);
      return {
        id: site.id,
        name: publicName,
        locale: site.locale,
        branding: { ...site.branding, title: site.branding.title ?? publicName },
        widget: site.widget,
        limits: { maxMessageChars: maxChars },
        language,
        ui: { widget: ui.widget, page: ui.page },
      };
    });
  }
  registerChatRoutes(app, deps.chat, {
    maxChars,
    rateLimit: limit,
    model: deps.llm.model,
    logQueries: http.logQueries,
    maxInFlightPerClient: http.maxInFlightPerClient,
    locale: site?.locale,
  });

  const probeHealth = async (): Promise<{ status: number; body: object }> => {
    const [llm, points] = await Promise.all([
      deps.llm.health(),
      deps.repository.countPoints(undefined, { exact: false }).catch(() => undefined),
    ]);
    const ok = llm.ok && llm.modelAvailable && points !== undefined;
    return {
      status: ok ? 200 : 503,
      body: {
        status: ok ? 'ok' : 'degraded',
        model: deps.llm.model,
        llm: { reachable: llm.ok, model_available: llm.modelAvailable, ...deps.llm.load },
        qdrant: { reachable: points !== undefined, collection: deps.repository.collection, points },
      },
    };
  };
  // The in-flight promise is cached, not just the result, so concurrent requests share one probe.
  let health: { at: number; snapshot: Promise<{ status: number; body: object }> } | undefined;

  app.get('/api/ai/health', { config: { rateLimit: healthLimit } }, async (_request, reply) => {
    if (!health || Date.now() - health.at > HEALTH_CACHE_MS) health = { at: Date.now(), snapshot: probeHealth() };
    const { status, body } = await health.snapshot;
    return reply.code(status).send(body);
  });

  const widgetPath = resolve('public/widget.js');
  app.get('/widget.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-cache')
      // The widget is loaded by other sites' pages; a page with Cross-Origin-Embedder-Policy: require-corp
      // refuses a cross-origin script without this header.
      .header('cross-origin-resource-policy', 'cross-origin')
      .send(await readFile(widgetPath, 'utf8'));
  });

  // Full-page assistant and admin panel, served as static HTML before the site catch-all.
  const page = (file: string) => async (_request: unknown, reply: import('fastify').FastifyReply) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(await readFile(resolve('public', file), 'utf8'));
  if (site?.pages.assistant) app.get('/asystent', page('asystent.html'));
  app.get('/admin', page('admin.html'));
  await registerSetupRoutes(app, {
    policy: accessPolicy,
    storage: deps.storage,
    indexer: deps.admin?.indexer,
    indexedPoints: () => deps.repository.countPoints(undefined, { exact: false }),
    limit: sharedLimit(http.rateLimits.setup),
    jobRateLimit: SETUP_JOB_RATE_LIMIT,
  });

  if (deps.webhook) {
    registerWebhookRoutes(app, { ...deps.webhook, rateLimit: { max: http.rateLimits.webhook, timeWindow: '1 minute' } });
  }

  // Login and change-password share one bucket: a stolen session must not get a fresh guess budget.
  if (deps.auth) {
    registerAuthRoutes(app, deps.auth, { allowedOrigins: accessPolicy.allowedOrigins, limit: sharedLimit(http.rateLimits.login) });
  }

  if (deps.admin) {
    await app.register(multipart, { limits: { fileSize: deps.adminConfig.maxUploadMb * 1024 * 1024, files: 1 } });
    // The webhook route is registered only with a long enough secret (webhook.ts), so the overview reports it only then.
    const webhookRegistered = (deps.webhook?.secret ?? '').length >= MIN_WEBHOOK_SECRET;
    registerAdminRoutes(app, {
      config: deps.adminConfig,
      storage: deps.storage,
      ...deps.admin,
      policy: accessPolicy,
      limit: sharedLimit(http.rateLimits.admin),
      statusRateLimit: { max: http.rateLimits.admin, timeWindow: '1 minute' },
      overview: {
        site: site && publicName !== undefined ? { id: site.id, name: publicName, locale: site.locale, logo: site.branding.logo } : undefined,
        llm: deps.llm,
        chain: deps.chain,
        repository: deps.repository,
        webhook: deps.webhook && webhookRegistered ? deps.webhook.scheduler : undefined,
        setupClosedFile: setupClosedFile(deps.storage.authDir),
      },
    });
  }

  if (http.serveSiteDir) {
    const navLabel = getLocale(siteLocale).widget.navLabel;
    await registerSiteRoutes(app, http.serveSiteDir, http.basePath, site?.pages.assistant ?? false, navLabel);
  }
  return app;
}
