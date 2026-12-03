import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, stripBasePath } from '../../src/app.js';
import type { ChatService } from '../../src/chat/service.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveBasePath, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { parseSiteConfig } from '../../src/site/config.js';

describe('resolveBasePath', () => {
  it.each([
    [undefined, ''],
    ['', ''],
    ['/', ''],
    ['assistant', '/assistant'],
    ['/assistant', '/assistant'],
    ['/assistant/', '/assistant'],
    ['  /assistant  ', '/assistant'],
    ['/a/b.c_d~e-f', '/a/b.c_d~e-f'],
  ])('normalises %j to %j', (raw, expected) => {
    expect(resolveBasePath(raw)).toBe(expected);
  });

  it.each(['//', '/a//b', '/a b', '/a?x=1', 'https://site.com/a', '/ассистент', '/a#b'])('rejects %j', (raw) => {
    expect(() => resolveBasePath(raw)).toThrow(/BASE_PATH/);
  });

  it('reaches HttpConfig through resolveHttp', () => {
    const env = parseEnv({ BASE_PATH: '/assistant/' });
    expect(resolveHttp(env, undefined, presentEnvKeys({ BASE_PATH: '/assistant/' })).basePath).toBe('/assistant');
    expect(resolveHttp(parseEnv({}), undefined, new Set()).basePath).toBe('');
  });
});

describe('stripBasePath', () => {
  it('strips the prefix and keeps the rest', () => {
    expect(stripBasePath('/assistant/api/ai/site', '/assistant')).toBe('/api/ai/site');
  });

  it('turns the bare prefix into the root', () => {
    expect(stripBasePath('/assistant', '/assistant')).toBe('/');
    expect(stripBasePath('/assistant/', '/assistant')).toBe('/');
  });

  it('keeps the query string', () => {
    expect(stripBasePath('/assistant?x=1', '/assistant')).toBe('/?x=1');
    expect(stripBasePath('/assistant/api/ai/site?x=1', '/assistant')).toBe('/api/ai/site?x=1');
  });

  it('leaves URLs without the prefix, and look-alikes of it, unchanged', () => {
    expect(stripBasePath('/api/ai/site', '/assistant')).toBe('/api/ai/site');
    expect(stripBasePath('/assistantx/api/ai/site', '/assistant')).toBe('/assistantx/api/ai/site');
  });

  it('does nothing without a base path', () => {
    expect(stripBasePath('/assistant/x', '')).toBe('/assistant/x');
  });
});

describe('buildApp under a base path', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function appAt(basePath: string): Promise<FastifyInstance> {
    const raw = { BASE_PATH: basePath };
    const env = parseEnv(raw);
    const site = parseSiteConfig({ id: 'site-a', name: 'Site A' });
    return buildApp({
      http: resolveHttp(env, site, presentEnvKeys(raw)),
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

  it('serves the API both with the prefix and without it', async () => {
    app = await appAt('/assistant');
    expect((await app.inject({ method: 'GET', url: '/assistant/api/ai/site' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/ai/site' })).statusCode).toBe(200);
  });

  it('serves the widget script under the prefix', async () => {
    app = await appAt('/assistant');
    const res = await app.inject({ method: 'GET', url: '/assistant/widget.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('javascript');
    // Loadable by a host page with Cross-Origin-Embedder-Policy: require-corp.
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('does not treat a longer first segment as the prefix', async () => {
    app = await appAt('/assistant');
    expect((await app.inject({ method: 'GET', url: '/assistantx/api/ai/site' })).statusCode).toBe(404);
  });

  it('without BASE_PATH the prefixed URL is simply not a route', async () => {
    app = await appAt('');
    expect((await app.inject({ method: 'GET', url: '/assistant/api/ai/site' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/ai/site' })).statusCode).toBe(200);
  });
});
