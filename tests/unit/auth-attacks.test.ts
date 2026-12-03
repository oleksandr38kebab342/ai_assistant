import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { SessionStore } from '../../src/auth/session.js';
import { AuthStore } from '../../src/auth/store.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import { outboundDefaults } from '../../src/http/outbound.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import { safeEqual } from '../../src/security/safe-equal.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';

// A pass-through spy: the real safeEqual runs, the spy only records what the policy compares.
vi.mock('../../src/security/safe-equal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/security/safe-equal.js')>();
  return { safeEqual: vi.fn(actual.safeEqual) };
});

const TOKEN = 'a-long-random-break-glass-token-0123';
const OWNER_EMAIL = 'owner@example.com';
const VIEWER_EMAIL = 'viewer@example.com';
const PASSWORD = 'correct horse battery';
/** What app.inject sends as Host by default, so the same-origin browser page sends this Origin. */
const SAME_ORIGIN = 'http://localhost:80';
/** A widget origin from the default CORS_ORIGINS list: allowed to read, never allowed to write. */
const WIDGET_ORIGIN = 'http://localhost:8787';
const SITE = 'https://example.com/';
const WEBHOOK_SECRET = 'w'.repeat(40);
const PAGE = [
  '<html><head><title>Приклад</title></head><body><main>',
  '<p>This page contains enough text for the indexer to keep it as a document.</p>',
  '<a href="/about">Про нас</a>',
  '</main></body></html>',
].join('');
const RECORD = { title: 'Оплата гуртожитку', questions: ['скільки коштує гуртожиток'], answer: 'Проживання коштує 1250 грн.' };

/** Limits raised so that tests about something else do not trip the shared buckets. */
const RELAXED = {
  ADMIN_RATE_LIMIT: '1000',
  SETUP_RATE_LIMIT: '1000',
  LOGIN_RATE_LIMIT: '1000',
  RATE_LIMIT_PER_MINUTE: '1000',
  WEBHOOK_RATE_LIMIT: '1000',
};
const TOKEN_ON = { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' };
const bearer = { 'x-admin-token': TOKEN };

type Method = 'GET' | 'HEAD' | 'POST' | 'DELETE' | 'OPTIONS';
interface Probe {
  method: Method;
  url: string;
  payload?: object;
}
const label = (p: Probe) => `${p.method} ${p.url}`;
const allStatus = (probes: Probe[], code: number) => Object.fromEntries(probes.map((p) => [label(p), code]));

const ADMIN_READ: Probe[] = [
  { method: 'GET', url: '/api/admin/manual' },
  { method: 'GET', url: '/api/admin/uploads' },
  { method: 'GET', url: '/api/admin/links' },
  { method: 'GET', url: '/api/admin/questions' },
  { method: 'GET', url: '/api/admin/quarantine' },
];
const ADMIN_WRITE: Probe[] = [
  { method: 'POST', url: '/api/admin/manual', payload: RECORD },
  { method: 'DELETE', url: '/api/admin/manual/rec-20260101-000000-abcd' },
  { method: 'POST', url: '/api/admin/link', payload: { url: 'https://example.com/a' } },
  { method: 'DELETE', url: '/api/admin/links/lnk-20260101-000000-abcd' },
  { method: 'DELETE', url: '/api/admin/uploads/file.txt' },
  { method: 'POST', url: '/api/admin/questions/q-0123456789abcdef/answer', payload: { answer: 'Так, 1250 грн.' } },
  { method: 'DELETE', url: '/api/admin/questions/q-0123456789abcdef' },
  { method: 'POST', url: '/api/admin/quarantine/doc-1/approve' },
  { method: 'DELETE', url: '/api/admin/quarantine/doc-1' },
];
const SETUP_WRITE: Probe[] = [
  { method: 'POST', url: '/api/setup/scan', payload: { url: SITE } },
  { method: 'POST', url: '/api/setup/pack', payload: { url: SITE, name: 'Демо' } },
  { method: 'POST', url: '/api/setup/apply', payload: { url: SITE, name: 'Демо', force: true } },
];
const SEARCH: Probe = { method: 'POST', url: '/api/ai/search', payload: { query: 'контакти' } };
const JOB: Probe = { method: 'GET', url: '/api/setup/job/no-such-job' };
const EVERY_SURFACE: Probe[] = [...ADMIN_READ, ...ADMIN_WRITE, ...SETUP_WRITE, SEARCH, JOB];

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
const realOutbound = outboundSnapshot();

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  Object.assign(outboundDefaults, realOutbound);
  vi.mocked(safeEqual).mockClear();
});

interface Sandbox {
  dir: string;
  env: Record<string, string>;
  authDir: string;
  usersFile: string;
  manualDir: string;
  siteConfig: string;
  knowledgeConfig: string;
}

/** A private temp tree. Every path the server may write to is inside it: never the repo's configs or data/. */
function sandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'auth-attacks-'));
  dirs.push(dir);
  if (!dir.startsWith(tmpdir())) throw new Error(`refusing to test outside the temp dir: ${dir}`);
  const authDir = join(dir, 'auth');
  const manualDir = join(dir, 'manual');
  const siteConfig = join(dir, 'site.config.json');
  const knowledgeConfig = join(dir, 'knowledge.config.json');
  const env = {
    MANUAL_DIR: manualDir,
    QUARANTINE_DIR: join(dir, 'quarantine'),
    AUTH_DIR: authDir,
    SITE_CONFIG: siteConfig,
    KNOWLEDGE_CONFIG: knowledgeConfig,
  };
  return { dir, env, authDir, usersFile: join(authDir, 'users.json'), manualDir, siteConfig, knowledgeConfig };
}

function seedUsers(sb: Sandbox, options: { viewer?: boolean } = {}): void {
  mkdirSync(sb.authDir, { recursive: true });
  new AuthStore(sb.usersFile, join(sb.authDir, 'audit.log')).bootstrap({ email: OWNER_EMAIL, password: PASSWORD });
  if (options.viewer) {
    const data = JSON.parse(readFileSync(sb.usersFile, 'utf8')) as { users: Record<string, unknown>[] };
    data.users.push({ ...data.users[0], id: 'usr-viewer', email: VIEWER_EMAIL, role: 'viewer' });
    writeFileSync(sb.usersFile, JSON.stringify(data));
  }
}

function userIdOf(sb: Sandbox, role: 'owner' | 'viewer'): string {
  const users = (JSON.parse(readFileSync(sb.usersFile, 'utf8')) as { users: { id: string; role: string }[] }).users;
  const user = users.find((u) => u.role === role);
  if (!user) throw new Error(`no ${role} in ${sb.usersFile}`);
  return user.id;
}

/** A live session cookie for the role, as the login route would have set it. */
function cookieFor(sessions: SessionStore, sb: Sandbox, role: 'owner' | 'viewer' = 'owner', name = 'assistant_session'): string {
  return `${name}=${sessions.create(userIdOf(sb, role)).token}`;
}

interface BootOptions {
  env?: Record<string, string>;
  sessions?: SessionStore;
  indexAll?: (docs: unknown[]) => Promise<{ documents: number; chunks: number; errors: number }>;
  webhook?: boolean;
}

/** The real app over the real access rule, limits and wizard, with stubs only where the network or the index would be. */
async function boot(sb: Sandbox, options: BootOptions = {}): Promise<{ app: FastifyInstance; sessions: SessionStore }> {
  const raw = { ...sb.env, ...options.env };
  const env = parseEnv(raw);
  const explicit = presentEnvKeys(raw);
  const sessions = options.sessions ?? new SessionStore(12);
  const store = new AuthStore(sb.usersFile, join(sb.authDir, 'audit.log'));
  const retriever = { retrieve: async () => ({ chunks: [], embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
  const llm = {
    async *events() {},
    async health() {
      return { ok: true, modelAvailable: true };
    },
    get load() {
      return {};
    },
    model: 'fake',
  } as unknown as LlmClient;
  const chat = new ChatService(retriever, llm, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Test',
    maxContextTokens: 4000,
    numCtx: 8192,
    maxAnswerTokens: 500,
  });
  const repository = { countPoints: async () => 1 } as unknown as KnowledgeRepository;
  const indexer = {
    indexOne: async () => undefined,
    removeDocument: async () => 1,
    indexAll: options.indexAll ?? (async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 })),
  };
  const app = await buildApp({
    http: resolveHttp(env, undefined, explicit),
    adminConfig: resolveAdmin(env),
    storage: resolveStorage(env),
    retriever,
    chat,
    llm,
    repository,
    admin: {
      indexer: indexer as never,
      pdf: { maxPages: 10 },
      html: { contentSelectors: ['main', 'body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
    },
    auth: { store, sessions, ttlHours: 12, secureCookie: false },
    webhook: options.webhook ? { secret: WEBHOOK_SECRET, scheduler: { trigger: () => ({ queued: true }) } as never } : undefined,
    logger: false,
  });
  apps.push(app);
  return { app, sessions };
}

/** Status per probe, keyed by "METHOD url", so a failing assertion names the request that answered wrongly. */
async function statuses(app: FastifyInstance, probes: Probe[], headers: Record<string, string | string[]> = {}) {
  const out: Record<string, number> = {};
  for (const p of probes) out[label(p)] = (await app.inject({ ...p, headers })).statusCode;
  return out;
}

/** The stub site: a start page with one link, no sitemap, every host resolving to a public address. */
function stubSite(): void {
  outboundDefaults.resolve = publicResolve;
  outboundDefaults.transport = async (url: string) =>
    String(url).endsWith('/sitemap.xml')
      ? new Response('not found', { status: 404 })
      : new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

async function waitForJob(app: FastifyInstance, jobId: string): Promise<{ state?: string; error?: string; documents?: number }> {
  let job: { state?: string; error?: string; documents?: number } = { state: 'running' };
  // Kept under the job poll's own limit of 60 per minute.
  for (let i = 0; i < 40 && job.state === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    job = (await app.inject({ method: 'GET', url: `/api/setup/job/${jobId}`, headers: bearer })).json();
  }
  return job;
}

/** The wizard's own sequence, with the token: scan, then apply, then the job to its end. */
async function completeWizard(sb: Sandbox, indexAll?: BootOptions['indexAll']) {
  stubSite();
  const booted = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED }, indexAll });
  const scan = await booted.app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } });
  expect(scan.statusCode).toBe(200);
  const applied = await booted.app.inject({
    method: 'POST',
    url: '/api/setup/apply',
    headers: bearer,
    payload: { url: SITE, name: 'Демо', force: true, useSitemap: scan.json().sitemapFound },
  });
  expect(applied.statusCode).toBe(202);
  const jobId = applied.json().jobId as string;
  const job = await waitForJob(booted.app, jobId);
  return { ...booted, jobId, job, flag: join(sb.authDir, 'setup-closed.json') };
}

// ---------------------------------------------------------------------------------------------
describe('attack 1: no session, a forged or stale session, another instance cookie', () => {
  it('no session and no token: 401 on every admin read and write, setup, search and the job poll', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: RELAXED });
    expect(await statuses(app, EVERY_SURFACE)).toEqual(allStatus(EVERY_SURFACE, 401));
  });

  it('a random cookie that is not a live session is not a session: 401 on every surface', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: RELAXED });
    const cookie = `assistant_session=${randomBytes(32).toString('base64url')}`;
    expect(await statuses(app, EVERY_SURFACE, { cookie, origin: SAME_ORIGIN })).toEqual(allStatus(EVERY_SURFACE, 401));
  });

  it('the session of a user marked disabled after the session was issued: 401, and a fresh login is refused too', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const sessions = new SessionStore(12);
    const cookie = cookieFor(sessions, sb);
    const data = JSON.parse(readFileSync(sb.usersFile, 'utf8')) as { users: Record<string, unknown>[] };
    for (const user of data.users) user.disabled = true;
    writeFileSync(sb.usersFile, JSON.stringify(data));
    const { app } = await boot(sb, { sessions, env: RELAXED });
    expect(await statuses(app, [...ADMIN_READ, ...ADMIN_WRITE, SEARCH], { cookie, origin: SAME_ORIGIN })).toEqual(
      allStatus([...ADMIN_READ, ...ADMIN_WRITE, SEARCH], 401),
    );
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: PASSWORD } });
    expect(login.statusCode).toBe(401);
  });

  it('the session of a user deleted from users.json: 401 on the admin panel and on the wizard', async () => {
    const sb = sandbox();
    seedUsers(sb, { viewer: true });
    const sessions = new SessionStore(12);
    const cookie = cookieFor(sessions, sb, 'owner');
    const data = JSON.parse(readFileSync(sb.usersFile, 'utf8')) as { users: { role: string }[] };
    writeFileSync(sb.usersFile, JSON.stringify({ users: data.users.filter((u) => u.role !== 'owner') }));
    const { app } = await boot(sb, { sessions, env: RELAXED });
    expect(await statuses(app, [...ADMIN_READ, ...SETUP_WRITE, SEARCH], { cookie, origin: SAME_ORIGIN })).toEqual(
      allStatus([...ADMIN_READ, ...SETUP_WRITE, SEARCH], 401),
    );
  });

  it('a valid session under another instance cookie name is not accepted: 401', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const sessions = new SessionStore(12);
    const cookie = cookieFor(sessions, sb, 'owner', 'assistant_session_other-instance');
    const { app } = await boot(sb, { sessions, env: RELAXED });
    expect(await statuses(app, [ADMIN_READ[0]!, ADMIN_WRITE[0]!, SETUP_WRITE[0]!, SEARCH], { cookie, origin: SAME_ORIGIN })).toEqual(
      allStatus([ADMIN_READ[0]!, ADMIN_WRITE[0]!, SETUP_WRITE[0]!, SEARCH], 401),
    );
  });

  it('a session ended by logout is no longer a session: 401', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const cookie = cookieFor(sessions, sb);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: SAME_ORIGIN } });
    expect(out.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { cookie } })).statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 2: a viewer session', () => {
  it('reads the admin panel (200) and is refused every admin write, setup call, search and the job poll (403 forbidden)', async () => {
    const sb = sandbox();
    seedUsers(sb, { viewer: true });
    const sessions = new SessionStore(12);
    const { app } = await boot(sb, { sessions, env: RELAXED });
    const headers = { cookie: cookieFor(sessions, sb, 'viewer'), origin: SAME_ORIGIN };
    expect(await statuses(app, ADMIN_READ, headers)).toEqual(allStatus(ADMIN_READ, 200));
    const refused = [...ADMIN_WRITE, ...SETUP_WRITE, SEARCH, JOB];
    expect(await statuses(app, refused, headers)).toEqual(allStatus(refused, 403));
    const body = await app.inject({ method: 'POST', url: '/api/admin/manual', headers, payload: RECORD });
    expect(body.json().error).toBe('forbidden');
  });

  it('a viewer without an Origin is refused the same way on writes (403, not 401 or a silent pass)', async () => {
    const sb = sandbox();
    seedUsers(sb, { viewer: true });
    const sessions = new SessionStore(12);
    const { app } = await boot(sb, { sessions, env: RELAXED });
    const headers = { cookie: cookieFor(sessions, sb, 'viewer') };
    expect(await statuses(app, [...ADMIN_WRITE, ...SETUP_WRITE], headers)).toEqual(allStatus([...ADMIN_WRITE, ...SETUP_WRITE], 403));
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 3: the break-glass token', () => {
  it('ALLOW_ADMIN_TOKEN off: the exact token is refused on admin, setup, search and the job poll (401)', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ADMIN_TOKEN: TOKEN, ...RELAXED } });
    expect(await statuses(app, EVERY_SURFACE, bearer)).toEqual(allStatus(EVERY_SURFACE, 401));
  });

  it('ALLOW_ADMIN_TOKEN on: every malformed or misplaced form of the token is refused with 401', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    const forms: Record<string, string | string[]>[] = [
      { 'x-admin-token': [TOKEN, TOKEN] }, // repeated header
      { 'x-admin-token': [TOKEN, 'guess'] },
      { 'x-admin-token': `${TOKEN} ` }, // trailing space
      { 'x-admin-token': `${TOKEN}\t` }, // trailing tab
      { 'x-admin-token': ` ${TOKEN}` }, // leading space
      { 'x-admin-token': TOKEN.toUpperCase() }, // case changed
      { 'x-admin-token': TOKEN.slice(0, -1) }, // prefix of the token
      { 'x-admin-token': `${TOKEN}x` }, // token plus suffix
      { 'x-admin-token': '' }, // empty header
      { authorization: `Bearer ${TOKEN}` }, // the token in the wrong header
    ];
    for (const headers of forms) {
      const shown = JSON.stringify(headers);
      const res = await app.inject({ method: 'GET', url: '/api/admin/manual', headers });
      expect({ form: shown, status: res.statusCode }).toEqual({ form: shown, status: 401 });
      const write = await app.inject({ method: 'POST', url: '/api/setup/scan', headers, payload: { url: SITE } });
      expect({ form: shown, status: write.statusCode }).toEqual({ form: shown, status: 401 });
      const search = await app.inject({ method: 'POST', url: '/api/ai/search', headers, payload: { query: 'x' } });
      expect({ form: shown, status: search.statusCode }).toEqual({ form: shown, status: 401 });
    }
    // The token in the query string is not read at all.
    expect((await app.inject({ method: 'GET', url: `/api/admin/manual?x-admin-token=${TOKEN}` })).statusCode).toBe(401);
  });

  it('ALLOW_ADMIN_TOKEN on: the exact token works on admin, search and setup; a write from it needs no Origin', async () => {
    const sb = sandbox();
    seedUsers(sb);
    stubSite();
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers: bearer })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/admin/manual', headers: bearer, payload: RECORD })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/ai/search', headers: bearer, payload: { query: 'x' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } })).statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 4: CSRF on writes, Origin, Referer and forwarded headers', () => {
  it('an owner cookie with no Origin is refused on every write and on the setup scan: 403 bad_origin', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const headers = { cookie: cookieFor(sessions, sb) };
    expect(await statuses(app, [...ADMIN_WRITE, ...SETUP_WRITE], headers)).toEqual(allStatus([...ADMIN_WRITE, ...SETUP_WRITE], 403));
    const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers, payload: RECORD });
    expect(res.json().error).toBe('bad_origin');
  });

  it('an owner cookie with a foreign, null, lookalike, pathful or widget Origin is refused: 403 bad_origin', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const cookie = cookieFor(sessions, sb);
    const origins = [
      'https://evil.example',
      'null',
      'http://localhost:80.evil.com',
      'http://localhost:80/admin',
      'https://localhost:80.evil',
      'http://localhost:81',
      WIDGET_ORIGIN,
    ];
    for (const origin of origins) {
      const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { cookie, origin }, payload: RECORD });
      expect({ origin, status: res.statusCode, error: res.json().error }).toEqual({ origin, status: 403, error: 'bad_origin' });
      const del = await app.inject({ method: 'DELETE', url: '/api/admin/manual/rec-20260101-000000-abcd', headers: { cookie, origin } });
      expect({ origin, status: del.statusCode }).toEqual({ origin, status: 403 });
    }
  });

  it('an owner cookie with our own Origin passes the rule (control)', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { cookie: cookieFor(sessions, sb), origin: SAME_ORIGIN }, payload: RECORD });
    expect(res.statusCode).toBe(201);
  });

  it('a Referer without an Origin does not stand in for one: a cookie write is refused (403)', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookieFor(sessions, sb), referer: `${SAME_ORIGIN}/admin` },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(403);
  });

  it('with TRUST_PROXY off, a forged X-Forwarded-Host or Forwarded header does not widen the allowed Origin: 403', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const cookie = cookieFor(sessions, sb);
    const attempts = [
      { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' },
      { origin: 'http://evil.example', 'x-forwarded-host': 'evil.example' },
      { origin: 'https://evil.example', forwarded: 'host=evil.example' },
      { origin: 'https://evil.example', 'x-forwarded-host': 'localhost:80' },
    ];
    for (const extra of attempts) {
      const shown = JSON.stringify(extra);
      const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { cookie, ...extra }, payload: RECORD });
      expect({ headers: shown, status: res.statusCode }).toEqual({ headers: shown, status: 403 });
    }
  });

  it('a token write from a foreign Origin is refused even though the token is valid: 403 bad_origin', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    const headers = { ...bearer, origin: 'https://evil.example' };
    const writes = [{ method: 'POST', url: '/api/admin/manual', payload: RECORD }, { method: 'POST', url: '/api/setup/scan', payload: { url: SITE } }] as const;
    for (const w of writes) {
      const res = await app.inject({ method: w.method, url: w.url, headers, payload: w.payload });
      expect({ url: w.url, status: res.statusCode }).toEqual({ url: w.url, status: 403 });
    }
  });

  it('logout and change-password refuse a foreign Origin and a missing one, and the session survives', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const cookie = cookieFor(sessions, sb);
    const password = { current: PASSWORD, next: 'new horse battery staple' };
    const attempts: { url: string; headers: Record<string, string>; payload?: object }[] = [
      { url: '/api/auth/logout', headers: { cookie } },
      { url: '/api/auth/logout', headers: { cookie, origin: 'https://evil.example' } },
      { url: '/api/auth/change-password', headers: { cookie }, payload: password },
      { url: '/api/auth/change-password', headers: { cookie, origin: 'https://evil.example' }, payload: password },
      { url: '/api/auth/change-password', headers: { cookie, origin: 'null' }, payload: password },
    ];
    for (const a of attempts) {
      const res = await app.inject({ method: 'POST', url: a.url, headers: a.headers, payload: a.payload });
      expect({ url: a.url, origin: a.headers.origin ?? '(none)', status: res.statusCode }).toEqual({
        url: a.url,
        origin: a.headers.origin ?? '(none)',
        status: 403,
      });
    }
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
    // The password is unchanged: a foreign page did not get to change it.
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: PASSWORD } })).statusCode).toBe(200);
  });

  it('a login from a foreign or null Origin is refused: 403', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: RELAXED });
    for (const origin of ['https://evil.example', 'null']) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin }, payload: { email: OWNER_EMAIL, password: PASSWORD } });
      expect({ origin, status: res.statusCode }).toEqual({ origin, status: 403 });
    }
  });

  it('a CORS preflight from a widget origin carrying x-admin-token writes nothing and grants no credentials', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/admin/manual',
      headers: {
        origin: WIDGET_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-admin-token,content-type',
      },
    });
    expect(preflight.statusCode).not.toBe(201);
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();
    // The preflight is not the request: the POST that follows from the widget origin is refused.
    const post = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { ...bearer, origin: WIDGET_ORIGIN }, payload: RECORD });
    expect(post.statusCode).toBe(403);
    expect(existsSync(join(sb.manualDir, 'records'))).toBe(false);
  });

  it('a preflight from an origin outside the CORS list gets no Allow-Origin header', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/admin/manual',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-admin-token' },
    });
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('HEAD on an admin write path writes nothing: HEAD on a POST-only route is not routed, HEAD on the list is a read', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    const onPostOnly = await app.inject({ method: 'HEAD', url: '/api/admin/link', headers: bearer });
    expect(onPostOnly.statusCode).toBe(404);
    const onList = await app.inject({ method: 'HEAD', url: '/api/admin/manual', headers: bearer });
    expect(onList.statusCode).toBe(200);
    expect(existsSync(join(sb.manualDir, 'records'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 5: the setup wizard closes after its first apply', () => {
  it('after the apply: the flag names the job; scan, pack and apply answer 410 with the token, the owner session, force=true or a wrong token', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions, job, jobId, flag } = await completeWizard(sb);
    expect(job.state).toBe('done');
    expect(JSON.parse(readFileSync(flag, 'utf8'))).toMatchObject({ job_id: jobId, by: 'token' });
    // The job poll still answers: the page must see that the job finished.
    expect((await app.inject({ method: 'GET', url: `/api/setup/job/${jobId}`, headers: bearer })).statusCode).toBe(200);

    const cookie = cookieFor(sessions, sb);
    const credentials: Record<string, string>[] = [bearer, { cookie, origin: SAME_ORIGIN }, { 'x-admin-token': 'guess' }, {}];
    for (const headers of credentials) {
      for (const probe of SETUP_WRITE) {
        const res = await app.inject({ ...probe, headers, payload: probe.payload });
        expect({ probe: label(probe), creds: Object.keys(headers).join(','), status: res.statusCode }).toEqual({
          probe: label(probe),
          creds: Object.keys(headers).join(','),
          status: 410,
        });
        expect(res.json().error).toBe('setup_closed');
        // The 410 is sent before any access check, so it must not reveal where the flag lives on the server.
        expect(res.json().message).not.toContain(sb.dir);
      }
    }
  });

  it('path spellings of the closed routes never reach the apply: none answers 200 or 202', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await completeWizard(sb);
    const cookie = cookieFor(sessions, sb);
    const spellings = [
      '/api/setup/apply/',
      '/API/setup/apply',
      '/api/setup//apply',
      '/api/setup/%61pply',
      '/api/setup/apply?force=true',
      '/api/setup/apply/?x=1',
      '/api/setup/apply;x=1',
      '/assistant/api/setup/apply',
      '/api/setup/./apply',
    ];
    for (const url of spellings) {
      for (const headers of [bearer, { cookie, origin: SAME_ORIGIN }]) {
        const res = await app.inject({ method: 'POST', url, headers, payload: { url: SITE, name: 'Демо', force: true } });
        expect({ url, status: res.statusCode }).not.toEqual({ url, status: 200 });
        expect({ url, status: res.statusCode }).not.toEqual({ url, status: 202 });
      }
    }
  });

  it('under BASE_PATH the closed routes answer 410 with and without the prefix; no prefix spelling reopens them', async () => {
    const sb = sandbox();
    seedUsers(sb);
    mkdirSync(sb.authDir, { recursive: true });
    writeFileSync(join(sb.authDir, 'setup-closed.json'), JSON.stringify({ closed_at: 'x', job_id: 'x', by: 'token' }));
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED, BASE_PATH: '/assistant' } });
    for (const url of ['/assistant/api/setup/apply', '/api/setup/apply', '/assistant/api/setup/apply?x=1']) {
      const res = await app.inject({ method: 'POST', url, headers: bearer, payload: { url: SITE, name: 'Демо', force: true } });
      expect({ url, status: res.statusCode }).toEqual({ url, status: 410 });
    }
    for (const url of ['/assistant/API/setup/apply', '/assistant//api/setup/apply', '/assistant/../api/setup/apply']) {
      const res = await app.inject({ method: 'POST', url, headers: bearer, payload: { url: SITE, name: 'Демо', force: true } });
      expect({ url, status: res.statusCode }).not.toEqual({ url, status: 200 });
      expect({ url, status: res.statusCode }).not.toEqual({ url, status: 202 });
    }
  });

  it('deleting the flag reopens the wizard at once, without a restart', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, flag } = await completeWizard(sb);
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } })).statusCode).toBe(410);
    rmSync(flag);
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } })).statusCode).toBe(200);
  });

  it('a failed apply job does not close the wizard', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, job, flag } = await completeWizard(sb, async () => {
      throw new Error('index is down');
    });
    expect(job.state).toBe('error');
    expect(existsSync(flag)).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } })).statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 6: rate limits (default limits, the production values)', () => {
  it('the admin bucket is shared: 30 requests over routes, methods, query strings and forged addresses use it up; the 31st is 429 before auth', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: TOKEN_ON });
    for (let i = 0; i < 30; i++) {
      const variant: Probe =
        i % 4 === 0
          ? { method: 'GET', url: ADMIN_READ[i % ADMIN_READ.length]!.url }
          : i % 4 === 1
            ? { method: 'HEAD', url: '/api/admin/manual' }
            : i % 4 === 2
              ? { method: 'GET', url: `/api/admin/uploads?n=${i}` }
              : { method: 'GET', url: `/api/admin/links?n=${i}` };
      const res = await app.inject({
        ...variant,
        headers: { ...bearer, 'x-forwarded-for': `10.0.0.${i + 1}`, 'x-real-ip': `10.1.0.${i + 1}` },
      });
      expect({ i, status: res.statusCode }).toEqual({ i, status: 200 });
    }
    // The 31st, with a wrong token, no token, and the right token: all 429, so no guess is tested after the limit.
    for (const headers of [{ 'x-admin-token': 'guess' }, {}, bearer]) {
      const res = await app.inject({ method: 'GET', url: '/api/admin/manual?n=31', headers });
      expect({ headers: Object.keys(headers).join(','), status: res.statusCode }).toEqual({ headers: Object.keys(headers).join(','), status: 429 });
      expect(res.json().error).toBe('rate_limited');
    }
    // A path variant that does not route to the admin panel is a 404, never a 200 that skips the bucket.
    expect((await app.inject({ method: 'GET', url: '/API/admin/manual', headers: bearer })).statusCode).not.toBe(200);
  });

  it('the setup bucket is shared by scan, pack, apply and their query variants: 20 wrong-token calls are 401, the 21st is 429 even with the right token', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: TOKEN_ON });
    const urls = ['/api/setup/scan', '/api/setup/pack', '/api/setup/apply', '/api/setup/scan?x=1'];
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({ method: 'POST', url: urls[i % urls.length]!, headers: { 'x-admin-token': 'guess' }, payload: {} });
      expect({ i, status: res.statusCode }).toEqual({ i, status: 401 });
    }
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: bearer, payload: { url: SITE } })).statusCode).toBe(429);
    // The job poll has its own limit and is not counted in the setup bucket.
    expect((await app.inject({ method: 'GET', url: '/api/setup/job/no-such-job', headers: bearer })).statusCode).toBe(404);
  });

  it('login and change-password share 10 per minute: the 11th is 429, and 429 comes before the password and Origin checks', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, {});
    const cookie = cookieFor(sessions, sb);
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: 'wrong guess' } })).statusCode).toBe(401);
      const changed = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie, origin: SAME_ORIGIN },
        payload: { current: 'wrong guess', next: 'new horse battery staple' },
      });
      expect(changed.statusCode).toBe(400);
    }
    const eleventh = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: PASSWORD } });
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json().error).toBe('rate_limited');
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: 'https://evil.example' }, payload: {} })).statusCode).toBe(429);
    expect(
      (await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { cookie, origin: SAME_ORIGIN }, payload: { current: PASSWORD, next: 'new horse battery staple' } })).statusCode,
    ).toBe(429);
  });

  it('search is 20 per minute on its route, counted before the token check: 20 wrong tokens are 401, the 21st is 429', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: TOKEN_ON });
    for (let i = 0; i < 20; i++) {
      expect((await app.inject({ method: 'POST', url: '/api/ai/search', headers: { 'x-admin-token': 'guess' }, payload: { query: 'x' } })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/api/ai/search', headers: bearer, payload: { query: 'x' } })).statusCode).toBe(429);
  });

  it('the webhook is 60 per minute: the 61st call with a wrong secret is 429', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { webhook: true });
    for (let i = 0; i < 60; i++) {
      expect((await app.inject({ method: 'POST', url: '/api/webhooks/reindex', headers: { 'x-webhook-secret': 'guess' } })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/api/webhooks/reindex', headers: { 'x-webhook-secret': 'guess' } })).statusCode).toBe(429);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 6b: the client address behind a proxy (rate-limit key and Origin host)', () => {
  it('TRUST_PROXY=1 (control): a client-forged X-Forwarded-For does not change the address counted, the 11th login is 429', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { TRUST_PROXY: '1' } });
    // The proxy appends the real client (198.51.100.7) after whatever the client sent.
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.7` }, payload: { email: OWNER_EMAIL, password: 'wrong guess' } });
    }
    const eleventh = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.7' }, payload: { email: OWNER_EMAIL, password: PASSWORD } });
    expect(eleventh.statusCode).toBe(429);
  });

  it('TRUST_PROXY=true (as .env.example describes it, "trust the nearest proxy"): a forged leftmost X-Forwarded-For cannot pick a fresh login bucket', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { TRUST_PROXY: 'true' } });
    // Same shape as the control: the proxy appends the real client; the client forged the first entry.
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.7` }, payload: { email: OWNER_EMAIL, password: 'wrong guess' } });
    }
    const eleventh = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.7' }, payload: { email: OWNER_EMAIL, password: PASSWORD } });
    expect(eleventh.statusCode).toBe(429);
  });

  it('TRUST_PROXY=1 (control): a forged X-Forwarded-Host does not widen the Origin rule: 403', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: { TRUST_PROXY: '1', ...RELAXED } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookieFor(sessions, sb), origin: 'https://evil.example', 'x-forwarded-host': 'evil.example, 198.51.100.7' },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(403);
  });

  it('TRUST_PROXY=1: a forged X-Forwarded-Host must not make a foreign Origin look like ours (403 expected)', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: { TRUST_PROXY: '1', ...RELAXED } });
    // Fastify takes request.host from X-Forwarded-Host once the socket peer is trusted, and authorize()
    // compares the Origin with request.host. A client that sends both values gets its own origin accepted.
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookieFor(sessions, sb), origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('bad_origin');
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 7: the token comparison', () => {
  it('safeEqual over fixed-width digests: a different length, a prefix, a suffix, a case change or an empty value is false; the exact value is true', () => {
    expect(safeEqual('a', TOKEN)).toBe(false);
    expect(safeEqual('', TOKEN)).toBe(false);
    expect(safeEqual(TOKEN.slice(0, 10), TOKEN)).toBe(false);
    expect(safeEqual(`${TOKEN}${TOKEN}`, TOKEN)).toBe(false);
    expect(safeEqual(TOKEN.toUpperCase(), TOKEN)).toBe(false);
    expect(safeEqual(TOKEN, TOKEN)).toBe(true);
  });

  it('the policy hands the presented token to safeEqual; an absent or empty header is not compared, a repeated header is never compared as the bare token', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: { ...TOKEN_ON, ...RELAXED } });
    vi.mocked(safeEqual).mockClear();
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { 'x-admin-token': 'guess' } })).statusCode).toBe(401);
    expect(vi.mocked(safeEqual)).toHaveBeenCalledWith('guess', TOKEN);

    vi.mocked(safeEqual).mockClear();
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { 'x-admin-token': '' } })).statusCode).toBe(401);
    expect(vi.mocked(safeEqual)).not.toHaveBeenCalled();

    // light-my-request, like Node, joins a repeated custom header into one string ("TOKEN,TOKEN"); that
    // string is refused, and the bare token is never the value compared.
    vi.mocked(safeEqual).mockClear();
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { 'x-admin-token': [TOKEN, TOKEN] } })).statusCode).toBe(401);
    expect(vi.mocked(safeEqual).mock.calls.every(([presented]) => presented !== TOKEN)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('attack 8: bonus', () => {
  it('login email values the pattern must refuse (a@-b, a@b-, a@b..c, a@.b, a@b_c, a space) are 400, never reaching the password check', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app } = await boot(sb, { env: RELAXED });
    for (const email of ['a@-b', 'a@b-', 'a@b..c', 'a@.b', 'a@b_c', 'a b@x', '@b.c', 'a@']) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
      expect({ email, status: res.statusCode }).toEqual({ email, status: 400 });
    }
  });

  it('login issues a new session and ignores a session cookie the browser already carries (no fixation)', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const fixed = 'attacker-chosen-session-value-0123456789';
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { cookie: `assistant_session=${fixed}` },
      payload: { email: OWNER_EMAIL, password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie.startsWith('assistant_session=')).toBe(true);
    expect(setCookie).not.toContain(fixed);
    expect(sessions.get(fixed)).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `assistant_session=${fixed}` } })).statusCode).toBe(401);
  });

  it('a password change ends the other sessions of that user and keeps the one that made the change', async () => {
    const sb = sandbox();
    seedUsers(sb);
    const { app, sessions } = await boot(sb, { env: RELAXED });
    const current = cookieFor(sessions, sb);
    const stolen = cookieFor(sessions, sb);
    const changed = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: current, origin: SAME_ORIGIN },
      payload: { current: PASSWORD, next: 'new horse battery staple' },
    });
    expect(changed.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: stolen } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: current } })).statusCode).toBe(200);
  });

  it('a disabled or deleted account cannot log in with its own password', async () => {
    const sb = sandbox();
    seedUsers(sb, { viewer: true });
    const data = JSON.parse(readFileSync(sb.usersFile, 'utf8')) as { users: { role: string; disabled?: boolean }[] };
    for (const user of data.users) if (user.role === 'viewer') user.disabled = true;
    writeFileSync(sb.usersFile, JSON.stringify(data));
    const { app } = await boot(sb, { env: RELAXED });
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'viewer@example.com', password: PASSWORD } });
    expect(res.statusCode).toBe(401);
  });
});
