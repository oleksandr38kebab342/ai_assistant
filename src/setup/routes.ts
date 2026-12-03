import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { authorize, sendDenied, type AccessPolicy, type Decision } from '../auth/policy.js';
import type { StorageConfig } from '../config/resolve.js';
import { indexingConfig } from '../config/resolve.js';
import { envSecret, type SecretReader } from '../config/secrets.js';
import { compileOrigins } from '../http/cors.js';
import { assertPublicUrl } from '../http/outbound.js';
import type { KnowledgeIndexer } from '../knowledge/indexer.js';
import { loadDocuments } from '../knowledge/loaders/index.js';
import { loadSiteConfig } from '../site/config.js';
import { buildSitePack, type SitePack } from '../site/pack.js';
import { PLATFORM_PROFILES, type Platform } from '../site/platforms.js';
import { scanSite, type ScanResult } from '../site/scan.js';
import { QuarantineStore } from '../security/quarantine.js';
import { writeFileAtomicSync } from '../storage/atomic.js';

export interface SetupDeps {
  /** The one access rule: a password session of an owner or admin, or the break-glass token. */
  policy: AccessPolicy;
  /** Where the generated configs are written (the server reloads them on restart), the review queue and the closing flag. */
  storage: Pick<StorageConfig, 'manualDir' | 'quarantineDir' | 'siteConfig' | 'knowledgeConfig' | 'authDir'>;
  /** Shared per-client limit for scan, pack and apply: one bucket. */
  limit?: preHandlerHookHandler;
  /** Per-route limit of the job poll, which the page calls every two seconds. */
  jobRateLimit?: { max: number; timeWindow: string };
  /** Live indexer from the admin deps; without it one-click apply returns 503. */
  indexer?: Pick<KnowledgeIndexer, 'indexAll'>;
  /** Reads the secrets that `env:` connection strings name; the same reader the knowledge CLI uses. */
  secrets?: SecretReader;
  /**
   * Points in the live index. A source that did not load in full blocks a rebuild only when this
   * says the index already holds points; a first build (no collection yet) goes on with warnings.
   * Without it the wizard assumes the index exists (fail-closed).
   */
  indexedPoints?: () => Promise<number>;
}

const SCAN_MAX_PAGES = 1000;
const PACK_MAX_PAGES = 5000;
const LINK_LIMIT = 200;

/**
 * The file that closes the wizard after its first successful apply. Its presence is checked on every
 * request, so deleting it reopens the wizard without a restart.
 */
export function setupClosedFile(authDir: string): string {
  return join(authDir, 'setup-closed.json');
}

const scanSchema = z.object({
  url: z.url(),
  maxPages: z.number().int().min(1).max(SCAN_MAX_PAGES).optional(),
});

const packSchema = z.object({
  url: z.url(),
  name: z.string().trim().min(1).max(120),
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
    .optional(),
  locale: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
    .optional(),
  maxPages: z.number().int().min(1).max(PACK_MAX_PAGES).optional(),
  /**
   * The sitemap fact from the scan of this site (`sitemapFound`). Without it the pack assumes a
   * sitemap, so a site that serves none is refused at apply. An API caller that omits it gets the
   * same fail-closed default as before.
   */
  useSitemap: z.boolean().optional(),
  /** The platform the scan detected (`platform`); its profile adds the platform's selectors and rules. */
  platform: z.enum(Object.keys(PLATFORM_PROFILES) as [Platform, ...Platform[]]).optional(),
  /**
   * Browser origins that may embed the widget: exact origins or https://*.site.com. Omitted: the start
   * site's origin and its www twin. "*" is refused.
   */
  allowedOrigins: z.array(z.string()).max(20).optional(),
});

/**
 * The origins that may embed the widget. A list from the operator is checked entry by entry and any
 * entry that is not a valid origin or wildcard refuses the whole pack. Without a list, the start site's
 * own origin and its www twin ("https://site.com" and "https://www.site.com") are used. IP hosts and
 * hosts with a port have no twin.
 */
function widgetOrigins(target: URL, given: string[] | undefined): string[] {
  if (given !== undefined) {
    const normalized = given.map((origin) => origin.trim().replace(/\/$/, ''));
    if (normalized.length === 0) throw new Error('Список allowedOrigins порожній: вкажіть хоча б один origin або не передавайте поле.');
    if (normalized.some((origin) => origin === '')) throw new Error('У allowedOrigins є порожній рядок.');
    const { warnings } = compileOrigins(normalized);
    if (warnings.length > 0) {
      throw new Error(
        `Некоректні значення в allowedOrigins (потрібен origin на кшталт https://site.com або піддомени https://*.site.com; "*" заборонено): ${warnings.join(' ')}`,
      );
    }
    return [...new Set(normalized)];
  }
  const origins = [target.origin];
  const isIpHost = target.hostname.startsWith('[') || isIP(target.hostname) !== 0;
  if (!isIpHost && target.port === '') {
    const host = target.hostname;
    const twin = host.startsWith('www.') ? host.slice('www.'.length) : `www.${host}`;
    origins.push(`${target.protocol}//${twin}`);
  }
  return origins;
}

/**
 * The wizard's pack. The start URL must be public (assertPublicUrl); the pack itself is built by the one
 * creator in site/pack.ts, the same one the CLI uses.
 */
async function packFor(input: z.infer<typeof packSchema>): Promise<SitePack> {
  const target = await assertPublicUrl(input.url);
  const pack = buildSitePack({
    url: target.href,
    name: input.name,
    id: input.id,
    locale: input.locale,
    maxPages: input.maxPages,
    // Taken from the scan when the caller has one; true only when nothing says otherwise.
    useSitemap: input.useSitemap ?? true,
    platform: input.platform,
  });
  pack.site.widget.allowedOrigins = widgetOrigins(target, input.allowedOrigins);
  return pack;
}

/**
 * Whether the live index already holds points. A missing collection (status 404) means a first build;
 * any other failure counts as "exists", so an unreachable index never lets a full rebuild through.
 */
async function liveIndexExists(deps: Pick<SetupDeps, 'indexedPoints'>): Promise<boolean> {
  if (!deps.indexedPoints) return true;
  try {
    return (await deps.indexedPoints()) > 0;
  } catch (e) {
    const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
    // Only Qdrant's own 404 for the collection means "no index yet". A message that merely mentions
    // "not found" (an HTML error page from a proxy, say) is not proof, so it keeps the index safe.
    return status !== 404;
  }
}

const BROKEN_LIST_LIMIT = 10;

/** "Биті посилання: …" for the pages the crawler could not fetch (HTTP error or network failure); empty when none. */
function brokenLinksLine(skipped: { source: string; reason: string }[]): string {
  const broken = skipped
    .filter((entry) => entry.reason.startsWith('HTTP ') || entry.reason.startsWith('fetch error'))
    .map((entry) => entry.source);
  if (!broken.length) return '';
  const shown = broken.slice(0, BROKEN_LIST_LIMIT).join(', ');
  const rest = broken.length > BROKEN_LIST_LIMIT ? `, …та ще ${broken.length - BROKEN_LIST_LIMIT}` : '';
  return `Биті посилання: ${shown}${rest}`;
}

interface SetupJob {
  id: string;
  state: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
  documents?: number;
  chunks?: number;
  errors?: number;
  error?: string;
  /** Set when the index was built although some sources did not load in full; the page shows them. */
  warnings?: string[];
  /** Set when the job is done: the new site settings (name, locale, widget) apply after a server restart. */
  restartRequired?: boolean;
}

const JOB_TTL_MS = 60 * 60 * 1000;

export async function registerSetupRoutes(app: FastifyInstance, deps: SetupDeps): Promise<void> {
  // The wizard takes the same access rule as the admin panel: a signed-in owner or admin, or the
  // break-glass token. With neither configured the API answers 503 (the one rule's admin_disabled).
  // GET /setup stays open so the page can explain what is missing.
  const closedFile = setupClosedFile(deps.storage.authDir);
  const limitHooks: preHandlerHookHandler[] = deps.limit ? [deps.limit] : [];
  // Once the first apply has finished the wizard is closed: a 410 before any access check, so a closed
  // wizard is no longer a surface for guessing the token. The file is checked on every request.
  const sendClosed = (reply: FastifyReply) =>
    reply.code(410).send({
      error: 'setup_closed',
      // No server path here: the answer goes out before any access check.
      message: 'Майстер закрито після першого налаштування. Щоб відкрити знову, власник видаляє setup-closed.json у каталозі AUTH_DIR на сервері.',
    });
  const closedGuard = async (_request: FastifyRequest, reply: FastifyReply) => {
    if (existsSync(closedFile)) return sendClosed(reply);
  };
  // The decision of each apply request, read again when its job finishes, to record who closed the wizard.
  const applyDecisions = new WeakMap<FastifyRequest, Decision>();
  const writeGuard = async (request: FastifyRequest, reply: FastifyReply) => {
    const decision = authorize(request, deps.policy, 'write');
    if (!decision.ok) return sendDenied(reply, decision);
    applyDecisions.set(request, decision);
  };
  const privilegedGuard = async (request: FastifyRequest, reply: FastifyReply) => {
    const decision = authorize(request, deps.policy, 'privileged');
    if (!decision.ok) return sendDenied(reply, decision);
  };
  const options = { preHandler: [...limitHooks, closedGuard, writeGuard] };
  const pollOptions = { preHandler: [privilegedGuard], config: { rateLimit: deps.jobRateLimit } };

  app.get('/setup', async (_request, reply) => {
    try {
      const html = await readFile(resolve('public/setup.html'), 'utf8');
      return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(html);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return reply.code(404).send({ error: 'not_found', message: 'Сторінку налаштування не знайдено.' });
      }
      throw e;
    }
  });

  app.post('/api/setup/scan', options, async (request, reply) => {
    const parsed = scanSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Некоректні дані.' });
    }
    let target: URL;
    try {
      target = await assertPublicUrl(parsed.data.url);
    } catch (e) {
      return reply.code(400).send({ error: 'invalid_request', message: (e as Error).message });
    }
    let result: ScanResult;
    try {
      result = await scanSite(target.href, { maxPages: parsed.data.maxPages });
    } catch (e) {
      request.log.warn({ event: 'setup_scan_failed', url: target.href, err: (e as Error).message });
      return reply.code(502).send({ error: 'scan_failed', message: (e as Error).message });
    }
    return reply.send({
      site: { url: target.href, host: target.host, title: result.title },
      links: result.links.slice(0, LINK_LIMIT),
      sitemapFound: result.sitemapFound,
      platform: result.platform,
      warnings: result.warnings,
    });
  });

  app.post('/api/setup/pack', options, async (request, reply) => {
    const parsed = packSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Некоректні дані.' });
    }
    let pack: SitePack;
    try {
      pack = await packFor(parsed.data);
    } catch (e) {
      return reply.code(400).send({ error: 'invalid_request', message: (e as Error).message });
    }

    // The pack is returned as a download and never written to disk: the operator chooses where
    // it lands, and importing it is a separate, explicit step.
    return reply
      .type('application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="${pack.site.id}-site-pack.json"`)
      .send(pack);
  });

  // --- Apply and index in one click ---

  const jobs = new Map<string, SetupJob>();
  const pruneJobs = () => {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, job] of jobs) {
      if (Date.parse(job.startedAt) < cutoff && job.state !== 'running') jobs.delete(id);
    }
  };

  /**
   * Closes the wizard once an apply job is done: the flag records when, by which job and by whom.
   * A failure to write it is logged and the job stays done; the wizard then simply stays open.
   */
  const closeWizard = (job: SetupJob, decision: Decision | undefined): void => {
    const by = decision?.ok && decision.via === 'session' ? `session:${decision.user?.email ?? ''}` : 'token';
    try {
      mkdirSync(dirname(closedFile), { recursive: true });
      writeFileAtomicSync(
        closedFile,
        JSON.stringify({ closed_at: new Date().toISOString(), job_id: job.id, documents: job.documents, chunks: job.chunks, by }, null, 2) + '\n',
        { mode: 0o600 },
      );
      app.log.info({ event: 'setup_closed', job_id: job.id, by });
    } catch (e) {
      app.log.error({ event: 'setup_close_failed', file: closedFile, err: (e as Error).message });
    }
  };

  const applySchema = packSchema.extend({ force: z.boolean().optional() });
  app.post('/api/setup/apply', options, async (request, reply) => {
    if (!deps.indexer) {
      return reply.code(503).send({ error: 'indexer_unavailable', message: 'Індексатор недоступний.' });
    }
    const parsed = applySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Некоректні дані.' });
    }
    let pack: SitePack;
    try {
      pack = await packFor(parsed.data);
    } catch (e) {
      return reply.code(400).send({ error: 'invalid_request', message: (e as Error).message });
    }

    const sitePath = resolve(deps.storage.siteConfig);
    const knowledgePath = resolve(deps.storage.knowledgeConfig);
    const exists = existsSync(sitePath) || existsSync(knowledgePath);
    if (exists && !parsed.data.force) {
      return reply.code(409).send({ error: 'already_configured', message: 'Конфіги вже існують; надішліть force=true.' });
    }
    if ([...jobs.values()].some((entry) => entry.state === 'running')) {
      return reply.code(409).send({ error: 'job_running', message: 'Індексація вже виконується.' });
    }
    // Checked again here: an apply that waited in packFor (DNS) while another one finished and closed
    // the wizard must not go on. From here to jobs.set nothing awaits, so the check holds.
    if (existsSync(closedFile)) return sendClosed(reply);
    const writeJson = (file: string, value: unknown) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileAtomicSync(file, JSON.stringify(value, null, 2));
    };
    // The wizard has no switch for the site's extra pages, so a forced re-apply keeps the ones the
    // current pack turned on (for example /asystent) instead of quietly resetting them to off.
    if (existsSync(sitePath)) {
      try {
        pack.site.pages = loadSiteConfig(sitePath).pages;
      } catch {
        // An unreadable pack is being replaced; the new one starts from the defaults.
      }
    }
    try {
      writeJson(sitePath, pack.site);
      writeJson(knowledgePath, pack.knowledge);
    } catch (e) {
      return reply.code(500).send({ error: 'write_failed', message: (e as Error).message });
    }

    pruneJobs();
    const job: SetupJob = {
      id: randomUUID(),
      state: 'running',
      startedAt: new Date().toISOString(),
    };
    jobs.set(job.id, job);
    const decision = applyDecisions.get(request);

    // Indexing takes minutes for a real site; the HTTP response returns immediately and the page
    // polls the job. Only one apply at a time, so two operators cannot swap the alias concurrently.
    const indexer = deps.indexer;
    void (async () => {
      try {
        const loaded = await loadDocuments(indexingConfig(pack.knowledge, deps.storage), {
          quarantine: new QuarantineStore(deps.storage.quarantineDir),
          secrets: deps.secrets ?? envSecret,
        });
        // The same rule as knowledge:index: a full rebuild replaces the whole index, so a source that
        // did not load in full would lose its documents. The wizard refuses and names the sources.
        if (loaded.incomplete.length) {
          const broken = brokenLinksLine(loaded.skipped);
          // A first build has nothing to lose, so it goes on and reports the gaps; a rebuild of a live index is refused.
          if (await liveIndexExists(deps)) {
            throw new Error(
              `Повну перебудову не запущено: ці джерела прочитані не повністю (їхні документи зникли б з індексу): ` +
                `${loaded.incomplete.join('; ')}. Виправте джерела й повторіть.` + (broken ? ` ${broken}.` : ''),
            );
          }
          job.warnings = [...loaded.incomplete, ...(broken ? [broken] : [])];
        }
        if (!loaded.documents.length) throw new Error('Сканування не знайшло жодного документа.');
        const stats = await indexer!.indexAll(loaded.documents);
        job.state = 'done';
        job.restartRequired = true;
        job.documents = stats.documents;
        job.chunks = stats.chunks;
        job.errors = stats.errors;
        closeWizard(job, decision);
      } catch (e) {
        job.state = 'error';
        job.error = (e as Error).message;
      } finally {
        job.finishedAt = new Date().toISOString();
      }
    })();

    return reply.code(202).send({
      jobId: job.id,
      restartRequired: true,
      message:
        'Конфіги записано. Після завершення індексації перезапустіть сервер, щоб нові налаштування сайту (назва, мова, віджет) набули чинності.',
    });
  });

  // The poll is not closed by the wizard's closing: the page must still see that the job finished.
  app.get('/api/setup/job/:id', pollOptions, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    pruneJobs();
    const job = jobs.get(id);
    if (!job) return reply.code(404).send({ error: 'not_found', message: 'Завдання не знайдено.' });
    return reply.send(job);
  });
}
