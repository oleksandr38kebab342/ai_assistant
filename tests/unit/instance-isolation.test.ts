import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { ChatService } from '../../src/chat/service.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveCollectionName, resolveConfig, resolveAdmin, resolveHttp, resolveInstanceId, resolveStorage } from '../../src/config/resolve.js';
import { knowledgeConfigSchema } from '../../src/config/knowledge.js';
import { AuthStore } from '../../src/auth/store.js';
import { clearSessionCookie, sessionCookie, sessionCookieName, SessionStore } from '../../src/auth/session.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { parseSiteConfig } from '../../src/site/config.js';

const site = (id: string) => parseSiteConfig({ id, name: `Site ${id}` });
const knowledge = () => knowledgeConfigSchema.parse({ sources: [{ type: 'files', path: './docs' }] });

/** Explicit keys come from the same raw map as the values, as the server does it. */
function resolveWith(raw: Record<string, string>, siteId?: string) {
  const env = parseEnv(raw);
  return resolveCollectionName(env, siteId === undefined ? undefined : site(siteId), presentEnvKeys(raw));
}

describe('collection name follows the instance', () => {
  it('without a site pack or an instance id, the neutral default name', () => {
    expect(resolveWith({})).toBe('site_knowledge');
  });

  it('a site pack gives <site id>_knowledge', () => {
    expect(resolveWith({}, 'site-a')).toBe('site-a_knowledge');
  });

  it('an explicit QDRANT_COLLECTION wins, even when it equals the legacy default', () => {
    expect(resolveWith({ QDRANT_COLLECTION: 'minoru_knowledge' }, 'site-a')).toBe('minoru_knowledge');
  });

  it('an explicit QDRANT_COLLECTION wins over another name', () => {
    expect(resolveWith({ QDRANT_COLLECTION: 'custom_index' }, 'site-a')).toBe('custom_index');
  });

  it('an empty QDRANT_COLLECTION counts as unset', () => {
    expect(resolveWith({ QDRANT_COLLECTION: '' }, 'site-a')).toBe('site-a_knowledge');
  });

  it('INSTANCE_ID overrides the site id', () => {
    expect(resolveWith({ INSTANCE_ID: 'kyiv-branch' }, 'site-a')).toBe('kyiv-branch_knowledge');
    expect(resolveWith({ INSTANCE_ID: 'kyiv-branch' })).toBe('kyiv-branch_knowledge');
  });

  it('two different site ids get two different collections', () => {
    expect(resolveWith({}, 'site-a')).not.toBe(resolveWith({}, 'site-b'));
  });

  it('rejects an INSTANCE_ID that is not a plain slug', () => {
    expect(() => parseEnv({ INSTANCE_ID: 'Bad Name' })).toThrow(/INSTANCE_ID/);
    expect(() => parseEnv({ INSTANCE_ID: 'a' })).toThrow(/INSTANCE_ID/);
  });

  it('resolveConfig carries the instance id, the collection and the cookie name', () => {
    const raw = { INSTANCE_ID: 'kyiv-branch' };
    const config = resolveConfig(parseEnv(raw), site('site-a'), knowledge(), presentEnvKeys(raw));
    expect(config.instanceId).toBe('kyiv-branch');
    expect(config.qdrantCollection).toBe('kyiv-branch_knowledge');
    expect(config.auth.cookieName).toBe('assistant_session_kyiv-branch');
    expect(config.auth.cookiePath).toBe('/');
  });

  it('resolveInstanceId is undefined without a site pack or INSTANCE_ID', () => {
    expect(resolveInstanceId(parseEnv({}), undefined, new Set())).toBeUndefined();
  });
});

describe('session cookie is named per instance', () => {
  it('sessionCookieName: assistant_session_<id>, or the historical name without an id', () => {
    expect(sessionCookieName('site-a')).toBe('assistant_session_site-a');
    expect(sessionCookieName()).toBe('assistant_session');
  });

  it('sessionCookie and clearSessionCookie keep their defaults', () => {
    expect(sessionCookie('tok', 1, false)).toMatch(/^assistant_session=tok; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3600$/);
    expect(clearSessionCookie()).toBe('assistant_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  });

  it('sessionCookie and clearSessionCookie use the given name and path', () => {
    expect(sessionCookie('tok', 1, true, 'assistant_session_site-a', '/assistant')).toContain('assistant_session_site-a=tok; Path=/assistant;');
    expect(clearSessionCookie('assistant_session_site-a', '/assistant')).toBe(
      'assistant_session_site-a=; Path=/assistant; HttpOnly; SameSite=Strict; Max-Age=0',
    );
  });
});

describe('login through buildApp uses the instance cookie', () => {
  const COOKIE = 'assistant_session_site-a';
  const EMAIL = 'admin@example.com';
  const PASSWORD = 'correct horse battery';
  let app: FastifyInstance | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function start(): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), 'instance-auth-'));
    const store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
    store.bootstrap({ email: EMAIL, password: PASSWORD });
    const raw = { INSTANCE_ID: 'site-a' };
    const env = parseEnv(raw);
    const explicit = presentEnvKeys(raw);
    const siteConfig = site('site-a');
    const config = resolveConfig(env, siteConfig, knowledge(), explicit);
    app = await buildApp({
      http: resolveHttp(env, siteConfig, explicit),
      adminConfig: resolveAdmin(env),
      storage: resolveStorage(env),
      site: siteConfig,
      retriever: {} as Retriever,
      chat: {} as ChatService,
      llm: { model: 'fake', health: async () => ({ ok: true, modelAvailable: true }) } as unknown as LlmClient,
      repository: {} as KnowledgeRepository,
      logger: false,
      auth: {
        store,
        sessions: new SessionStore(12),
        ttlHours: 12,
        secureCookie: false,
        cookieName: config.auth.cookieName,
        cookiePath: config.auth.cookiePath,
      },
    });
  }

  it('sets the instance cookie on login and accepts it on /api/auth/me', async () => {
    await start();
    const login = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: PASSWORD } });
    expect(login.statusCode).toBe(200);
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie.startsWith(`${COOKIE}=`)).toBe(true);
    expect(setCookie).toContain('Path=/');
    const pair = setCookie.split(';')[0]!;

    const me = await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: pair } });
    expect(me.statusCode).toBe(200);
  });

  it('does not accept a session cookie that carries another instance name', async () => {
    await start();
    const login = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: PASSWORD } });
    const token = String(login.headers['set-cookie']).split(';')[0]!.split('=')[1];
    const me = await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `assistant_session=${token}` } });
    expect(me.statusCode).toBe(401);
  });

  it('logout clears the instance cookie', async () => {
    await start();
    const login = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password: PASSWORD } });
    const pair = String(login.headers['set-cookie']).split(';')[0]!;
    const out = await app!.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: pair, origin: 'http://localhost:80' } });
    expect(String(out.headers['set-cookie'])).toContain(`${COOKIE}=; Path=/;`);
    const after = await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: pair } });
    expect(after.statusCode).toBe(401);
  });
});
