import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { SessionStore } from '../../src/auth/session.js';
import { AuthStore } from '../../src/auth/store.js';
import type { ChatService } from '../../src/chat/service.js';
import { QuestionStore } from '../../src/chat/unanswered.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import { ReindexScheduler } from '../../src/knowledge/webhook.js';
import type { LlmChain, LlmChainStatus } from '../../src/llm/events.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { parseSiteConfig } from '../../src/site/config.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery';
const VIEWER = 'viewer@example.com';
/** What app.inject sends as the Host header, so a same-origin page sends this Origin. */
const SAME_ORIGIN = 'http://localhost:80';
const RECORD = { title: 'Оплата гуртожитку', questions: ['скільки коштує гуртожиток'], answer: 'Проживання коштує 1250 грн.' };
const TOP_LEVEL = ['contract', 'counts', 'generated_at', 'index', 'llm', 'llm_chain', 'setup', 'site', 'webhook'];

interface OverviewBody {
  generated_at: string;
  site: { id: string; name: string; locale: string; logo: string | null } | null;
  index: { collection: string; chunks: number | null; documents: number | null } | null;
  contract: {
    version: number;
    search: string;
    build: string;
    total: number;
    unstamped: number;
    other_search: number;
    other_build: number;
    drift: boolean;
    warnings: string[];
  } | null;
  llm: { model: string; reachable: boolean; model_available: boolean; active: number | null; waiting: number | null } | null;
  llm_chain: LlmChainStatus | null;
  webhook: { state: 'idle' | 'waiting' | 'running'; pending: number; last: unknown } | null;
  setup: { closed: boolean; closed_at: string | null } | null;
  counts: { questions: number | null; quarantine: number | null; records: number | null; links: number | null; uploads: number | null };
}

const dirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Sources {
  site?: boolean;
  repository?: unknown;
  indexer?: unknown;
  llm?: unknown;
  chain?: unknown;
  webhook?: { secret: string | undefined; scheduler: ReindexScheduler };
}

interface Running {
  app: FastifyInstance;
  dir: string;
  /** A signed-in session cookie for the owner, or the viewer. */
  cookie: (who?: 'owner' | 'viewer') => string;
}

const healthyLlm = { model: 'fake-model', health: async () => ({ ok: true, modelAvailable: true }), load: { active: 0, waiting: 0 } };
const emptyRepository = {
  collection: 'kb',
  countPoints: async () => 0,
  contractCounts: async () => ({ total: 0, unstamped: 0, otherSearch: 0, otherBuild: 0 }),
  documentStates: async () => new Map(),
};

/** The app with the real access rule and the admin routes; every source is a fake the test controls. */
async function start(sources: Sources = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), 'admin-overview-'));
  dirs.push(dir);
  const raw: Record<string, string> = {
    MANUAL_DIR: join(dir, 'manual'),
    QUARANTINE_DIR: join(dir, 'quarantine'),
    AUTH_DIR: join(dir, 'auth'),
  };
  const env = parseEnv(raw);
  const explicit = presentEnvKeys(raw);

  const authDir = join(dir, 'auth');
  mkdirSync(authDir, { recursive: true });
  const usersFile = join(authDir, 'users.json');
  new AuthStore(usersFile, join(authDir, 'audit.log')).bootstrap({ email: EMAIL, password: PASSWORD });
  // A second account with the viewer role, the same way auth-policy.test.ts makes one.
  const data = JSON.parse(readFileSync(usersFile, 'utf8')) as { users: Record<string, unknown>[] };
  data.users.push({ ...data.users[0], id: 'usr-viewer', email: VIEWER, role: 'viewer' });
  writeFileSync(usersFile, JSON.stringify(data));
  const store = new AuthStore(usersFile, join(authDir, 'audit.log'));
  const sessions = new SessionStore(12);

  const site = sources.site ? parseSiteConfig({ id: 'site-a', name: 'Site A' }) : undefined;
  const app = await buildApp({
    http: resolveHttp(env, site, explicit),
    adminConfig: resolveAdmin(env),
    storage: resolveStorage(env),
    site,
    retriever: {} as Retriever,
    chat: {} as ChatService,
    llm: (sources.llm ?? healthyLlm) as LlmClient,
    chain: sources.chain as LlmChain | undefined,
    repository: (sources.repository ?? emptyRepository) as unknown as KnowledgeRepository,
    admin: {
      indexer: (sources.indexer ?? { indexOne: async () => undefined, removeDocument: async () => 1 }) as never,
      pdf: { maxPages: 10 },
      html: { contentSelectors: ['main', 'body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
      questions: new QuestionStore(join(dir, 'questions')),
    },
    auth: { store, sessions, ttlHours: 12, secureCookie: false },
    webhook: sources.webhook,
    logger: false,
  });
  apps.push(app);

  const cookie = (who: 'owner' | 'viewer' = 'owner'): string => {
    const user = store.verify(who === 'owner' ? EMAIL : VIEWER, PASSWORD);
    if (!user) throw new Error(`no ${who} in this test`);
    return `assistant_session=${sessions.create(user.id).token}`;
  };
  return { app, dir, cookie };
}

async function overview(running: Running, who: 'owner' | 'viewer' = 'owner') {
  return running.app.inject({ method: 'GET', url: '/api/admin/overview', headers: { cookie: running.cookie(who) } });
}

describe('GET /api/admin/overview', () => {
  it('refuses a request with no session', async () => {
    const running = await start();
    const res = await running.app.inject({ method: 'GET', url: '/api/admin/overview' });
    expect(res.statusCode).toBe(401);
  });

  it('answers a viewer with every top-level key', async () => {
    const running = await start();
    const res = await overview(running, 'viewer');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json() as object).sort()).toEqual(TOP_LEVEL);
  });

  it('reports the index, the contract drift, the llm, the site and the counts', async () => {
    const running = await start({
      site: true,
      repository: {
        collection: 'kb',
        countPoints: async () => 42,
        contractCounts: async () => ({ total: 42, unstamped: 2, otherSearch: 0, otherBuild: 0 }),
        documentStates: async () => new Map([['a', {}], ['b', {}]]),
      },
      indexer: {
        indexOne: async () => undefined,
        removeDocument: async () => 1,
        contract: { search: 's1', build: 'b1', params: { search: {}, build: {} } },
      },
      llm: { model: 'fake-model', health: async () => ({ ok: true, modelAvailable: true }), load: { active: 1, waiting: 0 } },
    });
    new QuestionStore(join(running.dir, 'questions')).add('Чи є паркінг?');
    const created = await running.app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: running.cookie('owner'), origin: SAME_ORIGIN },
      payload: RECORD,
    });
    expect(created.statusCode).toBe(201);

    const res = await overview(running);
    expect(res.statusCode).toBe(200);
    const body = res.json() as OverviewBody;
    expect(body.index).toEqual({ collection: 'kb', chunks: 42, documents: 2 });
    expect(body.contract).toMatchObject({ version: 1, search: 's1', build: 'b1', total: 42, unstamped: 2, other_search: 0, other_build: 0, drift: true });
    expect(body.contract?.warnings.length).toBeGreaterThan(0);
    expect(body.llm).toEqual({ model: 'fake-model', reachable: true, model_available: true, active: 1, waiting: 0 });
    expect(body.site).toEqual({ id: 'site-a', name: 'Site A', locale: 'uk', logo: null });
    expect(body.counts).toEqual({ questions: 1, quarantine: 0, records: 1, links: 0, uploads: 0 });
    expect(body.webhook).toBeNull();
    expect(body.setup).toEqual({ closed: false, closed_at: null });
  });

  it('a source that fails becomes null and the reply is still 200', async () => {
    const broken = async (): Promise<never> => {
      throw new Error('qdrant unreachable');
    };
    const running = await start({
      repository: { collection: 'kb', countPoints: broken, contractCounts: broken, documentStates: broken },
      indexer: { indexOne: async () => undefined, removeDocument: async () => 1 },
    });
    const res = await overview(running);
    expect(res.statusCode).toBe(200);
    const body = res.json() as OverviewBody;
    expect(body.site).toBeNull();
    expect(body.contract).toBeNull();
    expect(body.index).toEqual({ collection: 'kb', chunks: null, documents: null });
    expect(body.llm).toEqual({ model: 'fake-model', reachable: true, model_available: true, active: 0, waiting: 0 });
    expect(body.counts.questions).toBe(0);
  });

  it('an llm whose health throws becomes null, and the rest still answers', async () => {
    const running = await start({
      llm: { model: 'fake-model', health: async () => Promise.reject(new Error('ollama down')), load: { active: 0, waiting: 0 } },
    });
    const res = await overview(running);
    expect(res.statusCode).toBe(200);
    const body = res.json() as OverviewBody;
    expect(body.llm).toBeNull();
    expect(body.index).not.toBeNull();
  });

  it('reports the setup as closed with the time from its marker file', async () => {
    const running = await start();
    writeFileSync(join(running.dir, 'auth', 'setup-closed.json'), JSON.stringify({ closed_at: '2026-01-01T00:00:00.000Z' }));
    const body = (await overview(running)).json() as OverviewBody;
    expect(body.setup).toEqual({ closed: true, closed_at: '2026-01-01T00:00:00.000Z' });
  });

  it('reports the webhook only when its route is registered (a secret of at least 32 characters)', async () => {
    const scheduler = new ReindexScheduler(async () => undefined, 1000);
    const enabled = await start({ webhook: { secret: 'x'.repeat(40), scheduler } });
    const enabledBody = (await overview(enabled)).json() as OverviewBody;
    expect(enabledBody.webhook).toEqual({ state: 'idle', pending: 0, last: null });

    const disabled = await start({ webhook: { secret: 'short', scheduler } });
    const disabledBody = (await overview(disabled)).json() as OverviewBody;
    expect(disabledBody.webhook).toBeNull();
  });

  it('counts only the supported upload files, and the stored records and links', async () => {
    const running = await start();
    const uploads = join(running.dir, 'manual', 'uploads');
    const links = join(running.dir, 'manual', 'links');
    mkdirSync(uploads, { recursive: true });
    mkdirSync(links, { recursive: true });
    writeFileSync(join(uploads, 'a.pdf'), 'x');
    writeFileSync(join(uploads, 'notes.md'), 'x');
    writeFileSync(join(uploads, 'tool.exe'), 'x');
    writeFileSync(join(links, 'lnk-1.json'), '{}');
    const body = (await overview(running)).json() as OverviewBody;
    expect(body.counts).toEqual({ questions: 0, quarantine: 0, records: 0, links: 1, uploads: 2 });
  });

  it('shares one documents scroll for 30 seconds, and retries after a failed one', async () => {
    let calls = 0;
    const running = await start({
      repository: {
        collection: 'kb',
        countPoints: async () => 1,
        contractCounts: async () => ({ total: 1, unstamped: 0, otherSearch: 0, otherBuild: 0 }),
        documentStates: async () => {
          calls++;
          if (calls === 1) throw new Error('scroll interrupted');
          return new Map([['a', {}]]);
        },
      },
    });
    const first = (await overview(running)).json() as OverviewBody;
    expect(first.index?.documents).toBeNull();
    const second = (await overview(running)).json() as OverviewBody;
    expect(second.index?.documents).toBe(1);
    const third = (await overview(running)).json() as OverviewBody;
    expect(third.index?.documents).toBe(1);
    expect(calls).toBe(2);
  });
});

describe('GET /api/admin/overview: llm_chain', () => {
  const status: LlmChainStatus = {
    links: [
      { id: 'local', name: 'Локальна модель', model: 'qwen', cloud: false, state: 'down', lastError: 'timeout', lastErrorAt: '2026-12-02T10:00:00.000Z', lastSuccessAt: null },
      { id: 'gemini', name: 'Gemini', model: 'gemini-3.8-flash', cloud: true, state: 'ok', lastError: null, lastErrorAt: null, lastSuccessAt: '2026-12-02T10:01:00.000Z' },
    ],
    lastAnsweredBy: 'gemini',
  };

  it('reports the links and the last answer of the chain', async () => {
    const running = await start({ chain: { status: () => status } });
    const body = (await overview(running)).json() as OverviewBody;
    expect(body.llm_chain).toEqual(status);
  });

  it('is null when the app has no chain', async () => {
    const body = (await overview(await start())).json() as OverviewBody;
    expect(body.llm_chain).toBeNull();
  });

  it('is null when the chain status throws, and the rest still answers', async () => {
    const running = await start({
      chain: {
        status: () => {
          throw new Error('chain broken');
        },
      },
    });
    const res = await overview(running);
    expect(res.statusCode).toBe(200);
    const body = res.json() as OverviewBody;
    expect(body.llm_chain).toBeNull();
    expect(body.llm).not.toBeNull();
  });
});
