import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { SessionStore } from '../../src/auth/session.js';
import { AuthStore, PASSWORD_MIN, passwordProblem } from '../../src/auth/store.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';

const TOKEN = 'a-long-random-break-glass-token-0123';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery';
const VIEWER = 'viewer@example.com';
/** What app.inject sends as the Host header, so a same-origin page sends this Origin. */
const SAME_ORIGIN = 'http://localhost:80';
const RECORD = { title: 'Оплата гуртожитку', questions: ['скільки коштує гуртожиток'], answer: 'Проживання коштує 1250 грн.' };

const dirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface StartOptions {
  /** Raw env keys; the defaults of parseEnv apply to everything else. */
  env?: Record<string, string>;
  /** Create the owner (default true). Without it there is no password login at all. */
  owner?: boolean;
  /** Also create a viewer with the owner's password. */
  viewer?: boolean;
  email?: string;
}

interface Running {
  app: FastifyInstance;
  store?: AuthStore;
  sessions: SessionStore;
  /** A signed-in session cookie for the owner, or the viewer. */
  cookie: (who?: 'owner' | 'viewer') => string;
  dir: string;
}

/** The app with the real access rule, the real limits and an empty index behind it. */
async function start(options: StartOptions = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), 'auth-policy-'));
  dirs.push(dir);
  const raw: Record<string, string> = {
    MANUAL_DIR: join(dir, 'manual'),
    QUARANTINE_DIR: join(dir, 'quarantine'),
    AUTH_DIR: join(dir, 'auth'),
    ...options.env,
  };
  const env = parseEnv(raw);
  const explicit = presentEnvKeys(raw);
  const sessions = new SessionStore(12);
  let store: AuthStore | undefined;
  if (options.owner !== false) {
    const authDir = join(dir, 'auth');
    mkdirSync(authDir, { recursive: true });
    const usersFile = join(authDir, 'users.json');
    new AuthStore(usersFile, join(authDir, 'audit.log')).bootstrap({ email: options.email ?? EMAIL, password: PASSWORD });
    if (options.viewer) {
      const data = JSON.parse(readFileSync(usersFile, 'utf8')) as { users: Record<string, unknown>[] };
      data.users.push({ ...data.users[0], id: 'usr-viewer', email: VIEWER, role: 'viewer' });
      writeFileSync(usersFile, JSON.stringify(data));
    }
    store = new AuthStore(usersFile, join(authDir, 'audit.log'));
  }
  const retriever = { retrieve: async () => ({ chunks: [], embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
  const llm = { async *events() {}, async health() { return { ok: true, modelAvailable: true }; }, get load() { return {}; }, model: 'fake' } as unknown as LlmClient;
  const chat = new ChatService(retriever, llm, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Test', maxContextTokens: 4000, numCtx: 8192, maxAnswerTokens: 500,
  });
  const repository = { countPoints: async () => 1 } as unknown as KnowledgeRepository;
  const indexer = { indexOne: async () => undefined, removeDocument: async () => 1 };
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
    auth: store ? { store, sessions, ttlHours: 12, secureCookie: false } : undefined,
    logger: false,
  });
  apps.push(app);
  const cookie = (who: 'owner' | 'viewer' = 'owner'): string => {
    const user = store?.verify(who === 'owner' ? (options.email ?? EMAIL) : VIEWER, PASSWORD);
    if (!user) throw new Error(`no ${who} in this test`);
    return `assistant_session=${sessions.create(user.id).token}`;
  };
  return { app, store, sessions, cookie, dir };
}

const bearer = { 'x-admin-token': TOKEN };
const SEARCH = { url: '/api/ai/search', payload: { query: 'контакти' } };
const SCAN = { url: '/api/setup/scan', payload: { url: 'https://example.com/' } };

describe('one access rule: who gets in', () => {
  it('no session and no token: 401 on an admin read, an admin write, search and the setup scan', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/admin/manual', payload: RECORD })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', ...SEARCH })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', ...SCAN })).statusCode).toBe(401);
  });

  it('a cookie that is not a live session is not a session: 401', async () => {
    const { app } = await start();
    const res = await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { cookie: 'assistant_session=made-up-token' } });
    expect(res.statusCode).toBe(401);
  });

  it('a viewer reads the panel but cannot write, search or set up: 200, then 403', async () => {
    const { app, cookie } = await start({ viewer: true });
    const headers = { cookie: cookie('viewer'), origin: SAME_ORIGIN };
    expect((await app.inject({ method: 'GET', url: '/api/admin/manual', headers })).statusCode).toBe(200);
    const write = await app.inject({ method: 'POST', url: '/api/admin/manual', headers, payload: RECORD });
    expect(write.statusCode).toBe(403);
    expect(write.json().error).toBe('forbidden');
    expect((await app.inject({ method: 'POST', ...SEARCH, headers })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', ...SCAN, headers })).statusCode).toBe(403);
  });

  it('the break-glass token does nothing while ALLOW_ADMIN_TOKEN is off, and works when it is on', async () => {
    const off = await start({ env: { ADMIN_TOKEN: TOKEN } });
    expect((await off.app.inject({ method: 'GET', url: '/api/admin/manual', headers: bearer })).statusCode).toBe(401);
    expect((await off.app.inject({ method: 'POST', ...SEARCH, headers: bearer })).statusCode).toBe(401);
    expect((await off.app.inject({ method: 'POST', ...SCAN, headers: bearer })).statusCode).toBe(401);

    const on = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    expect((await on.app.inject({ method: 'GET', url: '/api/admin/manual', headers: bearer })).statusCode).toBe(200);
    expect((await on.app.inject({ method: 'POST', ...SEARCH, headers: bearer })).statusCode).toBe(200);
  });

  it('with no password login and the token switched off, nothing is configured: 503 admin_disabled', async () => {
    const { app } = await start({ owner: false, env: { ADMIN_TOKEN: TOKEN } });
    const res = await app.inject({ method: 'GET', url: '/api/admin/manual', headers: bearer });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('admin_disabled');
    const bare = await start({ owner: false });
    expect((await bare.app.inject({ method: 'GET', url: '/api/admin/status' })).json()).toMatchObject({ enabled: false, auth: false });
  });

  it('the status route reports that password login is on, without any sign-in', async () => {
    const { app } = await start();
    expect((await app.inject({ method: 'GET', url: '/api/admin/status' })).json()).toMatchObject({ enabled: true, auth: true });
  });
});

describe('Origin on writes (CSRF)', () => {
  it('an owner session writing without an Origin is refused: 403 bad_origin', async () => {
    const { app, cookie } = await start();
    const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { cookie: cookie() }, payload: RECORD });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('bad_origin');
  });

  it('an owner session writing from a foreign origin is refused: 403', async () => {
    const { app, cookie } = await start();
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookie(), origin: 'https://evil.example' },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('bad_origin');
  });

  it('an owner session writing from our own origin passes the rule', async () => {
    const { app, cookie } = await start();
    const res = await app.inject({ method: 'POST', url: '/api/admin/manual', headers: { cookie: cookie(), origin: SAME_ORIGIN }, payload: RECORD });
    expect(res.statusCode).toBe(201);
  });

  it('an origin listed in ADMIN_ALLOWED_ORIGINS passes the rule, a similar one does not', async () => {
    const { app, cookie } = await start({ env: { ADMIN_ALLOWED_ORIGINS: 'https://proxy.example/' } });
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookie(), origin: 'https://proxy.example' },
      payload: RECORD,
    });
    expect(allowed.statusCode).toBe(201);
    const similar = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { cookie: cookie(), origin: 'https://proxy.example.evil' },
      payload: RECORD,
    });
    expect(similar.statusCode).toBe(403);
  });

  it('a token write from a foreign origin is refused, even though the token is valid', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/manual',
      headers: { ...bearer, origin: 'https://evil.example' },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('bad_origin');
  });

  it('a token write without an Origin is allowed: a custom header is not ambient', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    expect((await app.inject({ method: 'POST', url: '/api/admin/manual', headers: bearer, payload: RECORD })).statusCode).toBe(201);
  });

  it('a read from a foreign origin is allowed', async () => {
    const { app, cookie } = await start();
    const res = await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { cookie: cookie(), origin: 'https://evil.example' } });
    expect(res.statusCode).toBe(200);
  });

  it('logout from a foreign origin or without an Origin is refused, and the session survives', async () => {
    const { app, cookie } = await start();
    const session = cookie();
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: session } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: session, origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session } })).statusCode).toBe(200);
  });

  it('under a base path the same-origin write passes the rule', async () => {
    const { app, cookie } = await start({ env: { BASE_PATH: '/assistant' } });
    const res = await app.inject({
      method: 'POST',
      url: '/assistant/api/admin/manual',
      headers: { cookie: cookie(), origin: SAME_ORIGIN },
      payload: RECORD,
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('login', () => {
  it('a login from a foreign origin is refused: 403', async () => {
    const { app } = await start();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://evil.example' },
      payload: { email: EMAIL, password: PASSWORD },
    });
    expect(res.statusCode).toBe(403);
  });

  it('a login without an Origin still works, since no session exists yet', async () => {
    const { app } = await start();
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: PASSWORD } });
    expect(res.statusCode).toBe(200);
  });

  it('login and change-password share one bucket of 10 per minute: the 11th attempt is 429', async () => {
    const { app, cookie } = await start();
    for (let i = 0; i < 5; i++) {
      expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: 'wrong guess' } })).statusCode).toBe(401);
    }
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: cookie(), origin: SAME_ORIGIN },
        payload: { current: 'wrong guess', next: 'new horse battery staple' },
      });
      expect(res.statusCode).toBe(400);
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: PASSWORD } });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe('rate_limited');
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('accepts the default admin address admin@localhost, which the old pattern refused', async () => {
    const { app } = await start({ email: 'admin@localhost' });
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@localhost', password: PASSWORD } });
    expect(res.statusCode).toBe(200);
  });
});

describe('rate limits: one bucket per surface', () => {
  it('the admin surface shares 30 requests per minute across its routes; the 31st is 429', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    const routes = ['/api/admin/manual', '/api/admin/uploads', '/api/admin/links', '/api/admin/questions', '/api/admin/quarantine'];
    for (let i = 0; i < 30; i++) {
      expect((await app.inject({ method: 'GET', url: routes[i % routes.length]!, headers: bearer })).statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'GET', url: routes[0]!, headers: bearer });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe('rate_limited');
  });

  it('a spoofed X-Forwarded-For does not reset the bucket when TRUST_PROXY is off', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    for (let i = 0; i < 30; i++) {
      await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { ...bearer, 'x-forwarded-for': `10.0.0.${i + 1}` } });
    }
    const blocked = await app.inject({ method: 'GET', url: '/api/admin/manual', headers: { ...bearer, 'x-forwarded-for': '10.9.9.9' } });
    expect(blocked.statusCode).toBe(429);
  });

  it('the setup surface shares 20 requests per minute across scan, pack and apply, counted before the token check', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    const guess = { 'x-admin-token': 'guess' };
    const urls = ['/api/setup/scan', '/api/setup/pack', '/api/setup/apply'];
    for (let i = 0; i < 20; i++) {
      expect((await app.inject({ method: 'POST', url: urls[i % urls.length]!, headers: guess, payload: {} })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/api/setup/scan', headers: guess, payload: {} })).statusCode).toBe(429);
  });

  it('the setup job poll is not in the setup bucket: it keeps answering after 20 scans', async () => {
    const { app } = await start({ env: { ADMIN_TOKEN: TOKEN, ALLOW_ADMIN_TOKEN: 'true' } });
    for (let i = 0; i < 20; i++) await app.inject({ method: 'POST', url: '/api/setup/scan', headers: { 'x-admin-token': 'guess' }, payload: {} });
    const poll = await app.inject({ method: 'GET', url: '/api/setup/job/no-such-job', headers: bearer });
    expect(poll.statusCode).toBe(404);
  });
});

describe('ADMIN_ALLOWED_ORIGINS parsing', () => {
  it('trims and drops one trailing slash', () => {
    const admin = resolveAdmin(parseEnv({ ADMIN_ALLOWED_ORIGINS: ' https://proxy.example/ , http://127.0.0.1:8787 ' }));
    expect(admin.allowedOrigins).toEqual(['https://proxy.example', 'http://127.0.0.1:8787']);
  });

  it('an entry that is not exactly an origin stops the start', () => {
    expect(() => resolveAdmin(parseEnv({ ADMIN_ALLOWED_ORIGINS: 'https://proxy.example/admin' }))).toThrow(
      'ADMIN_ALLOWED_ORIGINS: "https://proxy.example/admin" is not an origin',
    );
    expect(() => resolveAdmin(parseEnv({ ADMIN_ALLOWED_ORIGINS: 'proxy.example' }))).toThrow('is not an origin');
  });
});

describe('ADMIN_EMAIL rule', () => {
  it('accepts admin@localhost, the default and an explicit value', () => {
    expect(parseEnv({}).ADMIN_EMAIL).toBe('admin@localhost');
    expect(parseEnv({ ADMIN_EMAIL: 'admin@localhost' }).ADMIN_EMAIL).toBe('admin@localhost');
  });

  it('refuses an address with a space in it', () => {
    expect(() => parseEnv({ ADMIN_EMAIL: 'a b@x' })).toThrow(/ADMIN_EMAIL/);
  });
});

describe('password rule', () => {
  it('bootstrap refuses a supplied password that is too short, and creates no owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-pw-'));
    dirs.push(dir);
    const store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
    expect(() => store.bootstrap({ email: EMAIL, password: '123456789' })).toThrow(`Пароль має бути від ${PASSWORD_MIN} символів.`);
    expect(store.verify(EMAIL, '123456789')).toBeUndefined();
    expect(() => store.bootstrap({ email: EMAIL, password: PASSWORD })).not.toThrow();
  });

  it('setPassword refuses a short password and keeps the old one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-pw-'));
    dirs.push(dir);
    const store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
    store.bootstrap({ email: EMAIL, password: PASSWORD });
    const id = store.verify(EMAIL, PASSWORD)!.id;
    expect(() => store.setPassword(id, 'short')).toThrow(/Пароль/);
    expect(store.verify(EMAIL, PASSWORD)).toBeDefined();
  });

  it('the rule itself: 10 characters pass, 9 and 401 do not', () => {
    expect(passwordProblem('1234567890')).toBeUndefined();
    expect(passwordProblem('123456789')).toBe(`Пароль має бути від ${PASSWORD_MIN} символів.`);
    expect(passwordProblem('x'.repeat(400))).toBeUndefined();
    expect(passwordProblem('x'.repeat(401))).toBe('Пароль має бути не довший за 400 символів.');
  });

  it('change-password refuses a new password under the minimum with the shared text', async () => {
    const { app, cookie } = await start();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: cookie(), origin: SAME_ORIGIN },
      payload: { current: PASSWORD, next: 'short' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe(`Новий пароль має бути від ${PASSWORD_MIN} символів.`);
  });

  it('a bootstrap that finds an owner already present does not check the password', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-pw-'));
    dirs.push(dir);
    const store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
    store.bootstrap({ email: EMAIL, password: PASSWORD });
    expect(store.bootstrap({ email: EMAIL, password: 'short' })).toEqual({ created: false });
  });
});
