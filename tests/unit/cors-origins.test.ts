import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { ChatService } from '../../src/chat/service.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import { compileOrigins } from '../../src/http/cors.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { parseSiteConfig } from '../../src/site/config.js';

describe('compileOrigins: exact origins', () => {
  const matcher = compileOrigins(['https://site.com']);

  it('matches the same scheme and host', () => {
    expect(matcher.matches('https://site.com')).toBe(true);
    expect(matcher.warnings).toEqual([]);
  });

  it('does not match another subdomain, scheme or port', () => {
    expect(matcher.matches('https://www.site.com')).toBe(false);
    expect(matcher.matches('http://site.com')).toBe(false);
    expect(matcher.matches('https://site.com:8443')).toBe(false);
  });

  it('normalises whitespace, case and a trailing slash', () => {
    expect(compileOrigins(['  HTTPS://Site.com/ ']).matches('https://site.com')).toBe(true);
  });

  it('matches nothing for an empty list', () => {
    expect(compileOrigins([]).matches('https://site.com')).toBe(false);
  });

  it('rejects values that are not an origin', () => {
    expect(compileOrigins(['https://site.com']).matches('null')).toBe(false);
    expect(compileOrigins(['https://site.com']).matches('not a url')).toBe(false);
  });
});

describe('compileOrigins: subdomain wildcards', () => {
  const matcher = compileOrigins(['https://*.site.com']);

  it('matches a subdomain of any depth with the same scheme', () => {
    expect(matcher.matches('https://blog.site.com')).toBe(true);
    expect(matcher.matches('https://a.b.site.com')).toBe(true);
    expect(matcher.warnings).toEqual([]);
  });

  it('does not match site.com itself', () => {
    expect(matcher.matches('https://site.com')).toBe(false);
  });

  it('does not match a host that merely ends with the same letters', () => {
    expect(matcher.matches('https://evilsite.com')).toBe(false);
    expect(matcher.matches('https://site.com.evil.com')).toBe(false);
  });

  it('does not match another scheme', () => {
    expect(matcher.matches('http://blog.site.com')).toBe(false);
  });

  it('requires the port when the entry names one, and the default port otherwise', () => {
    expect(matcher.matches('https://blog.site.com:8443')).toBe(false);
    const withPort = compileOrigins(['https://*.site.com:8443']);
    expect(withPort.matches('https://blog.site.com:8443')).toBe(true);
    expect(withPort.matches('https://blog.site.com')).toBe(false);
  });
});

describe('compileOrigins: refused and invalid entries', () => {
  it.each(['*', 'http://*', 'https://*'])('never honours a bare %s', (entry) => {
    const matcher = compileOrigins([entry]);
    expect(matcher.warnings).toHaveLength(1);
    expect(matcher.matches('https://anything.example')).toBe(false);
  });

  it('drops invalid entries with a warning and keeps the valid ones', () => {
    const matcher = compileOrigins(['site.com', 'https://a.com/path', 'https://*.com', 'https://good.com']);
    expect(matcher.warnings).toHaveLength(3);
    expect(matcher.matches('https://good.com')).toBe(true);
    expect(matcher.matches('https://a.com')).toBe(false);
  });

  it('refuses a wildcard over a public zone such as com.ua, and keeps one over a domain in it', () => {
    const matcher = compileOrigins(['https://*.com.ua', 'https://*.co.uk', 'https://*.kiev.ua', 'https://*.shop.com.ua']);
    expect(matcher.warnings).toHaveLength(3);
    expect(matcher.warnings[0]).toMatch(/public zone com\.ua/);
    expect(matcher.matches('https://anyone.com.ua')).toBe(false);
    expect(matcher.matches('https://evil.kiev.ua')).toBe(false);
    expect(matcher.matches('https://www.shop.com.ua')).toBe(true);
  });

  it('keeps a wildcard over an ordinary two-label domain', () => {
    const matcher = compileOrigins(['https://*.chnu.edu.ua', 'https://*.example.ua']);
    expect(matcher.warnings).toEqual([]);
    expect(matcher.matches('https://iftkn.chnu.edu.ua')).toBe(true);
    expect(matcher.matches('https://blog.example.ua')).toBe(true);
  });
});

const LOCAL_ORIGINS = 'http://localhost:8787,http://127.0.0.1:8787';

async function appWith(raw: Record<string, string>): Promise<FastifyInstance> {
  const env = parseEnv(raw);
  const explicit = presentEnvKeys(raw);
  const site = parseSiteConfig({ id: 'site-a', name: 'Site A' });
  return buildApp({
    http: resolveHttp(env, site, explicit),
    adminConfig: resolveAdmin(env),
    storage: resolveStorage(env),
    site,
    retriever: {} as Retriever,
    chat: {} as ChatService,
    llm: { model: 'fake', health: async () => ({ ok: true, modelAvailable: true }) } as unknown as LlmClient,
    repository: {} as KnowledgeRepository,
    logger: false,
  });
}

describe('buildApp CORS', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const corsFor = async (origin: string | undefined): Promise<string | undefined> => {
    const headers = origin === undefined ? {} : { origin };
    const res = await app!.inject({ method: 'GET', url: '/api/ai/site', headers });
    expect(res.statusCode).toBe(200);
    return res.headers['access-control-allow-origin'] as string | undefined;
  };

  it('allows an exact origin from CORS_ORIGINS', async () => {
    app = await appWith({ CORS_ORIGINS: `https://site.com,${LOCAL_ORIGINS}` });
    expect(await corsFor('https://site.com')).toBe('https://site.com');
  });

  it('allows a subdomain matched by a wildcard entry', async () => {
    app = await appWith({ CORS_ORIGINS: 'https://*.site.com' });
    expect(await corsFor('https://blog.site.com')).toBe('https://blog.site.com');
  });

  it('gives no CORS header to an origin that only looks similar', async () => {
    app = await appWith({ CORS_ORIGINS: 'https://*.site.com' });
    expect(await corsFor('https://evilsite.com')).toBeUndefined();
  });

  it('ignores a bare wildcard entry', async () => {
    app = await appWith({ CORS_ORIGINS: '*' });
    expect(await corsFor('https://anything.example')).toBeUndefined();
  });

  it('leaves requests without an Origin header alone', async () => {
    app = await appWith({ CORS_ORIGINS: 'https://*.site.com' });
    expect(await corsFor(undefined)).toBeUndefined();
  });
});
