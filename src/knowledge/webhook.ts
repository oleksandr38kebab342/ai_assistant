import type { FastifyInstance, FastifyRequest } from 'fastify';
import { safeEqual } from '../security/safe-equal.js';
import type { IndexStats } from './indexer.js';

/** Shorter secrets are refused: a webhook URL is often visible to everyone who can edit the CMS. */
export const MIN_WEBHOOK_SECRET = 32;

interface ReindexRun {
  startedAt: string;
  finishedAt?: string;
  /** Webhook calls this run covers. */
  triggers: number;
  stats?: Pick<IndexStats, 'documents' | 'created' | 'changed' | 'unchanged' | 'deleted' | 'deletionsSkipped' | 'errors'>;
  error?: string;
}

interface ReindexStatus {
  state: 'idle' | 'waiting' | 'running';
  /** Calls received since the last run started. */
  pending: number;
  last?: ReindexRun;
}

/**
 * Collects webhook calls into update runs. A CMS fires one call per saved entry, so a burst of edits
 * waits `debounceMs` after the last call and then runs one update; a call that arrives during a run
 * schedules exactly one more run after it, and never a second run at the same time.
 */
export class ReindexScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private pending = 0;
  private last: ReindexRun | undefined;

  constructor(
    private readonly run: () => Promise<ReindexRun['stats']>,
    private readonly debounceMs: number,
    private readonly log: (message: string) => void = () => {},
  ) {}

  trigger(): ReindexStatus {
    this.pending++;
    if (!this.running) this.arm();
    return this.status();
  }

  status(): ReindexStatus {
    const state = this.running ? 'running' : this.timer ? 'waiting' : 'idle';
    return { state, pending: this.pending, ...(this.last ? { last: this.last } : {}) };
  }

  /** Resolves when no run is waiting or running; for tests and shutdown. */
  async idle(): Promise<void> {
    while (this.running || this.timer) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.execute();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private async execute(): Promise<void> {
    this.running = true;
    const run: ReindexRun = { startedAt: new Date().toISOString(), triggers: this.pending };
    this.pending = 0;
    try {
      run.stats = await this.run();
      this.log(`webhook reindex: ${JSON.stringify(run.stats)}`);
    } catch (e) {
      run.error = (e as Error).message;
      this.log(`webhook reindex failed: ${run.error}`);
    } finally {
      run.finishedAt = new Date().toISOString();
      this.last = run;
      this.running = false;
      if (this.pending > 0) this.arm();
    }
  }
}

/** The secret from "x-webhook-secret" or "Authorization: Bearer …"; a repeated header is no secret. */
function presented(request: FastifyRequest): string {
  const header = request.headers['x-webhook-secret'];
  if (typeof header === 'string') return header;
  const auth = request.headers.authorization;
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '');
  return '';
}

/**
 * POST /api/webhooks/reindex: a CMS calls it after content changes (Contentful, Umbraco, Strapi,
 * Directus and WordPress webhooks can all send a custom header). The body is ignored: the update
 * reads every source again and only re-embeds what changed. GET on the same path, with the same
 * secret, shows the state and the last run. Not registered without a secret.
 */
export function registerWebhookRoutes(
  app: FastifyInstance,
  deps: { secret: string | undefined; scheduler: ReindexScheduler; rateLimit: object },
): void {
  const secret = deps.secret;
  if (!secret || secret.length < MIN_WEBHOOK_SECRET) return;
  const authorized = (request: FastifyRequest) => safeEqual(presented(request), secret);
  const options = { config: { rateLimit: deps.rateLimit } };

  app.post('/api/webhooks/reindex', options, async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: 'unauthorized', message: 'Invalid webhook secret.' });
    return reply.code(202).send(deps.scheduler.trigger());
  });
  app.get('/api/webhooks/reindex', options, async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: 'unauthorized', message: 'Invalid webhook secret.' });
    return deps.scheduler.status();
  });
}
