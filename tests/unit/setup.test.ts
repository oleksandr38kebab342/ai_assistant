import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { outboundDefaults } from '../../src/http/outbound.js';
import { registerSetupRoutes, type SetupDeps } from '../../src/setup/routes.js';
import { buildSitePack } from '../../src/site/pack.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';
import { tokenPolicy } from './support/policy.js';
import { SessionStore } from '../../src/auth/session.js';
import { AuthStore } from '../../src/auth/store.js';

const TOKEN = 'test-token';

/** The storage the wizard reads, all under one directory. */
function storageAt(dir: string, quarantine = join(dir, 'quarantine')): SetupDeps['storage'] {
  return {
    manualDir: join(dir, 'manual'),
    quarantineDir: quarantine,
    siteConfig: join(dir, 'site.config.json'),
    knowledgeConfig: join(dir, 'knowledge.config.json'),
    authDir: join(dir, 'auth'),
  };
}
const PAGE = [
  '<html><head><title>Приклад</title></head><body><main>',
  '<p>This page contains enough text for the indexer to keep it as a document.</p>',
  '<a href="/about">Про нас</a>',
  '</main></body></html>',
].join('');

/**
 * The fake site, served through the outbound client: the scan and the crawl both read from it. Every name
 * resolves to a public address (a test may replace the resolver). Returns the transport spy.
 */
function stubSite(serve: (input: URL | string | Request) => Response | Promise<Response>) {
  outboundDefaults.resolve = publicResolve;
  const transport = vi.fn(async (url: string) => serve(url));
  outboundDefaults.transport = transport;
  return transport;
}

/** One HTML page with a single link and a missing sitemap.xml, as a real small site behaves. */
function mockScanFetch() {
  return stubSite(async (input: URL | string | Request) => {
    const href = String(input);
    if (href.endsWith('/sitemap.xml')) return new Response('not found', { status: 404 });
    return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  });
}

describe('setup wizard', () => {
  const realOutbound = outboundSnapshot();
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await registerSetupRoutes(app, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(join(tmpdir(), 'setup-root'), join(tmpdir(), 'setup-quarantine')),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    Object.assign(outboundDefaults, realOutbound);
  });

  it('serves the setup page', async () => {
    const res = await app.inject({ method: 'GET', url: '/setup' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Налаштування асистента');
  });

  it('scans a page and returns its title, links and sitemap status', async () => {
    mockScanFetch();
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/scan',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.site.title).toBe('Приклад');
    expect(body.site.host).toBe('example.com');
    expect(body.links).toContain('https://example.com/about');
    expect(body.links.length).toBe(2);
    expect(body.sitemapFound).toBe(false);
  });

  it('serves exactly the pack the shared creator builds for the same input', async () => {
    const payload = { url: 'https://example.com/start', name: 'Example', maxPages: 40, useSitemap: false };
    const res = await app.inject({ method: 'POST', url: '/api/setup/pack', headers: { 'x-admin-token': TOKEN }, payload });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const expected = buildSitePack({ url: payload.url, name: payload.name, maxPages: payload.maxPages, useSitemap: payload.useSitemap });
    // The wizard adds the widget origins on top of the shared creator's pack.
    expected.site.widget.allowedOrigins = ['https://example.com', 'https://www.example.com'];
    expect(body).toEqual({ ...expected, exportedAt: body.exportedAt });
  });

  it('builds a site pack with an id derived from the host and a crawler source', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/start', name: 'Демо' },
    });
    expect(res.statusCode).toBe(200);
    const pack = res.json();
    expect(pack.schemaVersion).toBe(1);
    expect(pack.site.id).toBe('example-com');
    expect(pack.knowledge.sources[0].type).toBe('crawler');
    expect(pack.knowledge.sources[0].startUrl).toBe('https://example.com/start');
    expect(pack.knowledge.documents.allowedHosts).toContain('example.com');
    expect(res.headers['content-disposition']).toContain('example-com-site-pack.json');
  });

  const packWith = (extra: Record<string, unknown>, url = 'https://example.com') =>
    app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url, name: 'Демо', ...extra },
    });

  it('sets the widget origins to the start site and its www twin', async () => {
    const res = await packWith({});
    expect(res.statusCode).toBe(200);
    expect(res.json().site.widget.allowedOrigins).toEqual(['https://example.com', 'https://www.example.com']);
  });

  it('gives a www start site the bare host as its twin', async () => {
    const res = await packWith({}, 'https://www.example.com');
    expect(res.json().site.widget.allowedOrigins).toEqual(['https://www.example.com', 'https://example.com']);
  });

  it('uses the origins the operator lists, as given', async () => {
    const res = await packWith({ allowedOrigins: ['https://site.com', 'https://*.site.com'] });
    expect(res.statusCode).toBe(200);
    expect(res.json().site.widget.allowedOrigins).toEqual(['https://site.com', 'https://*.site.com']);
  });

  it.each([
    [{ allowedOrigins: ['*'] }, 'allowedOrigins'],
    [{ allowedOrigins: ['https://*'] }, 'allowedOrigins'],
    [{ allowedOrigins: ['site.com'] }, 'allowedOrigins'],
    [{ allowedOrigins: [] }, 'allowedOrigins'],
    [{ allowedOrigins: [''] }, 'allowedOrigins'],
  ])('refuses %j with a Ukrainian message', async (extra, word) => {
    const res = await packWith(extra);
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain(word);
    expect(res.json().message).toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
  });

  it('does not add a twin for a host with a port', async () => {
    const res = await packWith({}, 'https://example.com:8443');
    expect(res.json().site.widget.allowedOrigins).toEqual(['https://example.com:8443']);
  });


  it('is disabled when the break-glass token is not allowed, so it can be closed after setup', async () => {
    const closed = Fastify({ logger: false });
    await registerSetupRoutes(closed, {
      policy: tokenPolicy(TOKEN, false),
      storage: storageAt(join(tmpdir(), 'setup-closed')),
    });
    await closed.ready();
    try {
      const res = await closed.inject({
        method: 'POST',
        url: '/api/setup/scan',
        headers: { 'x-admin-token': TOKEN, 'content-type': 'application/json' },
        payload: { url: 'https://example.org' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('admin_disabled');
    } finally {
      await closed.close();
    }
  });

  // The apply path builds a crawler that uses the sitemap, so a site that serves one is a complete run.
  const siteWithSitemap = () =>
    stubSite(async (input: URL | string | Request) => {
      const href = String(input);
      if (href.endsWith('/sitemap.xml')) return new Response('<urlset><url><loc>https://example.com/</loc></url></urlset>', { status: 200 });
      return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    });

  it('scan reports the platform and the pack applies its profile', async () => {
    stubSite(async (input: URL | string | Request) =>
      String(input).endsWith('/sitemap.xml')
        ? new Response('not found', { status: 404 })
        : new Response(PAGE.replace('<head>', '<head><meta name="generator" content="WordPress 6.6">'), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
    );
    const scan = await app.inject({
      method: 'POST',
      url: '/api/setup/scan',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/' },
    });
    expect(scan.json().platform).toBe('wordpress');

    const payload = { url: 'https://example.com/', name: 'Демо', useSitemap: false, platform: 'wordpress' };
    const res = await app.inject({ method: 'POST', url: '/api/setup/pack', headers: { 'x-admin-token': TOKEN }, payload });
    expect(res.statusCode).toBe(200);
    const expected = buildSitePack({ url: payload.url, name: payload.name, useSitemap: false, platform: 'wordpress' });
    const generic = buildSitePack({ url: payload.url, name: payload.name, useSitemap: false });
    expect(res.json().knowledge).toEqual(expected.knowledge);
    expect(res.json().knowledge).not.toEqual(generic.knowledge);
  });

  it('refuses a platform it does not know', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо', platform: 'frontpage' },
    });
    expect(res.statusCode).toBe(400);
  });

  // The wizard has no switch for pages.assistant; a forced re-apply used to reset /asystent to off.
  it('a forced re-apply keeps the pages the current site pack turned on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-pages-'));
    writeFileSync(
      join(dir, 'site.config.json'),
      JSON.stringify({ id: 'old-site', name: 'Old', locale: 'uk', pages: { assistant: true } }),
      'utf8',
    );
    const indexer = { indexAll: (async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 })) as never };
    const app2 = Fastify({ logger: false });
    await registerSetupRoutes(app2, { policy: tokenPolicy(TOKEN), storage: storageAt(dir), indexer });
    await app2.ready();
    siteWithSitemap();
    try {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(202);
      const site = JSON.parse(readFileSync(join(dir, 'site.config.json'), 'utf8'));
      expect(site.id).toBe('example-com');
      expect(site.pages).toEqual({ assistant: true });
    } finally {
      await app2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies configs and runs the indexer in the background', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-apply-'));
    const indexer = {
      indexAll: (async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length * 3, errors: 0 })) as never,
    };
    const app2 = Fastify({ logger: false });
    await registerSetupRoutes(app2, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer,
    });
    await app2.ready();
    siteWithSitemap();
    try {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(202);
      const { jobId } = res.json();
      let job: { state: string; documents?: number } = { state: 'running' };
      for (let i = 0; i < 100 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await app2.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers: { 'x-admin-token': TOKEN } })).json();
      }
      expect(job.state).toBe('done');
      expect(job.documents).toBeGreaterThan(0);
      const site = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(join(dir, 'site.config.json'), 'utf8')));
      expect(site.id).toBe('example-com');
    } finally {
      await app2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The wizard indexes the manual records from the folder the admin panel writes to (MANUAL_DIR), not from
  // a folder the knowledge file names. The record is read from storage.manualDir and reaches the indexer.
  it('apply indexes a manual record from the storage folder the admin panel writes to', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-manual-'));
    mkdirSync(join(dir, 'manual', 'records'), { recursive: true });
    writeFileSync(
      join(dir, 'manual', 'records', 'wizard-check.json'),
      JSON.stringify({ id: 'wizard-check', title: 'Запис майстра', questions: ['перевірка майстра'], answer: 'Ручний запис із папки адмінки.' }),
      'utf8',
    );
    const indexAll = vi.fn(async (docs: { title: string; source_type: string }[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 }));
    const app2 = Fastify({ logger: false });
    await registerSetupRoutes(app2, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
    });
    await app2.ready();
    siteWithSitemap();
    try {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(202);
      const { jobId } = res.json();
      let job: { state: string } = { state: 'running' };
      for (let i = 0; i < 100 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await app2.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers: { 'x-admin-token': TOKEN } })).json();
      }
      expect(job.state).toBe('done');
      const indexed = indexAll.mock.calls[0]?.[0] ?? [];
      expect(indexed.some((d) => d.source_type === 'manual' && d.title === 'Запис майстра')).toBe(true);
    } finally {
      await app2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Step 2.7 regression: the wizard rewrites knowledge.config.json. A knowledge file that named another
  // manual folder must not move the records: they are still read from storage.manualDir after the rewrite.
  it('a rewritten knowledge config does not move the manual records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-rewrite-'));
    mkdirSync(join(dir, 'manual', 'records'), { recursive: true });
    writeFileSync(
      join(dir, 'manual', 'records', 'kept.json'),
      JSON.stringify({ id: 'kept', title: 'Запис без переміщення', questions: ['де записи'], answer: 'Лишається у теці адмінки.' }),
      'utf8',
    );
    writeFileSync(join(dir, 'knowledge.config.json'), JSON.stringify({ manualDir: join(dir, 'old-place'), sources: [] }), 'utf8');
    const indexAll = vi.fn(async (docs: { title: string }[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 }));
    const app2 = Fastify({ logger: false });
    await registerSetupRoutes(app2, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
    });
    await app2.ready();
    siteWithSitemap();
    try {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(202);
      const { jobId } = res.json();
      let job: { state: string } = { state: 'running' };
      for (let i = 0; i < 100 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await app2.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers: { 'x-admin-token': TOKEN } })).json();
      }
      expect(job.state).toBe('done');
      const rewritten = JSON.parse(readFileSync(join(dir, 'knowledge.config.json'), 'utf8')) as Record<string, unknown>;
      expect('manualDir' in rewritten).toBe(false);
      const titles = (indexAll.mock.calls[0]?.[0] ?? []).map((d) => d.title);
      expect(titles).toContain('Запис без переміщення');
    } finally {
      await app2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A full rebuild replaces the index: a source that did not load in full must stop it, with the reason.
  it('does not rebuild the index when a source did not load in full, and names the source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-incomplete-'));
    const indexAll = vi.fn(async (docs: unknown[]) => ({ documents: docs.length, chunks: 0, errors: 0 }));
    const app2 = Fastify({ logger: false });
    await registerSetupRoutes(app2, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
    });
    await app2.ready();
    stubSite(async () => new Response('down', { status: 503 }));
    try {
      const res = await app2.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(202);
      const { jobId } = res.json();
      let job: { state: string; error?: string } = { state: 'running' };
      for (let i = 0; i < 200 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await app2.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers: { 'x-admin-token': TOKEN } })).json();
      }
      expect(indexAll).not.toHaveBeenCalled();
      expect(job.state).toBe('error');
      expect(job.error).toMatch(/прочитані не повністю/);
      expect(job.error).toMatch(/example\.com: 1 of 1 pages failed to load/);
    } finally {
      await app2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The wizard takes the sitemap fact from its scan. A site with no sitemap must finish, not be refused.
  const noSitemapSite = () =>
    stubSite(async (input: URL | string | Request) => {
      if (String(input).endsWith('/sitemap.xml')) return new Response('not found', { status: 404 });
      return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    });

  async function wizardServer(dir: string) {
    const indexAll = vi.fn(async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length * 3, errors: 0 }));
    const server = Fastify({ logger: false });
    await registerSetupRoutes(server, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
    });
    await server.ready();
    return { server, indexAll };
  }

  /** The page's own sequence: scan, then apply with the sitemapFound the scan returned. */
  async function scanThenApply(server: FastifyInstance, dir: string) {
    const scan = (
      await server.inject({
        method: 'POST',
        url: '/api/setup/scan',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/' },
      })
    ).json();
    const res = await server.inject({
      method: 'POST',
      url: '/api/setup/apply',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо', force: true, useSitemap: scan.sitemapFound },
    });
    expect(res.statusCode).toBe(202);
    let job: { state: string; error?: string; documents?: number } = { state: 'running' };
    for (let i = 0; i < 200 && job.state === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      job = (await server.inject({ method: 'GET', url: '/api/setup/job/' + res.json().jobId, headers: { 'x-admin-token': TOKEN } })).json();
    }
    const knowledge = JSON.parse(readFileSync(join(dir, 'knowledge.config.json'), 'utf8'));
    return { scan, job, knowledge, jobId: res.json().jobId as string };
  }

  it('finishes a site without a sitemap: the crawler starts at the start page and indexes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-nositemap-'));
    const { server, indexAll } = await wizardServer(dir);
    noSitemapSite();
    try {
      const { scan, job, knowledge } = await scanThenApply(server, dir);
      expect(scan.sitemapFound).toBe(false);
      expect(knowledge.sources[0].useSitemap).toBe(false);
      expect(knowledge.sources[0].startUrl).toBe('https://example.com/');
      expect(job.state).toBe('done');
      expect(job.error).toBeUndefined();
      expect(indexAll).toHaveBeenCalledTimes(1);
      // The start page and the page it links to: the crawler followed links instead of the sitemap.
      const indexed = indexAll.mock.calls[0]![0] as Array<{ url: string }>;
      expect(indexed.map((doc) => doc.url)).toEqual(['/', '/about']);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the sitemap source for a site whose scan found a sitemap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-sitemap-'));
    const { server, indexAll } = await wizardServer(dir);
    siteWithSitemap();
    try {
      const { scan, job, knowledge } = await scanThenApply(server, dir);
      expect(scan.sitemapFound).toBe(true);
      expect(knowledge.sources[0].useSitemap).toBe(true);
      expect(job.state).toBe('done');
      expect(indexAll).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the scanned sitemap fact into the pack', async () => {
    const without = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо', useSitemap: false },
    });
    expect(without.statusCode).toBe(200);
    expect(without.json().knowledge.sources[0].useSitemap).toBe(false);

    const withSitemap = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо', useSitemap: true },
    });
    expect(withSitemap.json().knowledge.sources[0].useSitemap).toBe(true);
  });

  it('assumes a sitemap only when the caller sends no fact (the fail-closed default)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().knowledge.sources[0].useSitemap).toBe(true);
  });

  it('rejects a sitemap fact that is not a boolean', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/pack',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/', name: 'Демо', useSitemap: 'no' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });

  it('refuses a loopback URL before scanning', async () => {
    const transport = mockScanFetch();
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/scan',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'http://127.0.0.1/' },
    });
    expect(res.statusCode).toBe(400);
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves to a private address, before any request', async () => {
    const transport = mockScanFetch();
    outboundDefaults.resolve = async () => [{ address: '10.0.0.1', family: 4 }];
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/scan',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://intranet.example.com/' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
    expect(transport).not.toHaveBeenCalled();
  });

  it('a start page that redirects to a loopback address fails the scan with 502, and nothing reaches that address', async () => {
    const transport = stubSite(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/private' } }));
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup/scan',
      headers: { 'x-admin-token': TOKEN },
      payload: { url: 'https://example.com/' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('scan_failed');
    // Only the start page was requested; the redirect target was refused before any connection.
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[0]).toBe('https://example.com/');
  });

  it('refuses a pack for a private URL, and the download is not built', async () => {
    const transport = stubSite(async () => new Response('unused'));
    outboundDefaults.resolve = async () => [{ address: '192.168.1.10', family: 4 }];
    const res = await packWith({}, 'https://intranet.example.com');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses to apply a private URL, and writes no config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-private-'));
    const { server, indexAll } = await wizardServer(dir);
    const transport = stubSite(async () => new Response('unused'));
    outboundDefaults.resolve = async () => [{ address: '10.0.0.1', family: 4 }];
    try {
      const res = await server.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://intranet.example.com/', name: 'Демо', force: true },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_request');
      expect(transport).not.toHaveBeenCalled();
      expect(indexAll).not.toHaveBeenCalled();
      expect(existsSync(join(dir, 'site.config.json'))).toBe(false);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the wizard-built crawler source never allows private networks', async () => {
    const res = await packWith({});
    expect(res.statusCode).toBe(200);
    expect(res.json().knowledge.sources[0].allowPrivateNetworks).toBe(false);
  });

  // A site whose menu links to a page that is gone: /a and /b load, /broken answers 404 (1 of 4 pages, above the 20% line).
  // The crawler keeps a page only above minContentChars (80 by default), so each page carries a full paragraph.
  const PARAGRAPH =
    'Це абзац тексту сайту, який достатньо довгий, щоб індексатор зберіг сторінку як документ і віддав її асистенту разом із рештою.';
  const MENU_PAGE =
    `<html><head><title>Меню</title></head><body><main><p>${PARAGRAPH}</p>` +
    '<a href="/a">A</a><a href="/b">B</a><a href="/broken">C</a></main></body></html>';
  const LEAF_PAGE = `<html><head><title>Сторінка</title></head><body><main><p>${PARAGRAPH}</p></main></body></html>`;

  function brokenMenuSite() {
    stubSite(async (input: URL | string | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/sitemap.xml' || pathname === '/broken') return new Response('not found', { status: 404 });
      const html = pathname === '/' ? MENU_PAGE : LEAF_PAGE;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    });
  }

  /** Applies the broken-menu site with the given live-index probe and returns the 202 reply, the final job and the indexer spy. */
  async function applyBrokenMenuSite(extra: { indexedPoints?: () => Promise<number> }) {
    const dir = mkdtempSync(join(tmpdir(), 'setup-broken-'));
    const indexAll = vi.fn(async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 }));
    const server = Fastify({ logger: false });
    await registerSetupRoutes(server, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
      ...extra,
    });
    await server.ready();
    brokenMenuSite();
    try {
      const res = await server.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { 'x-admin-token': TOKEN },
        payload: { url: 'https://example.com/', name: 'Демо', force: true, useSitemap: false },
      });
      expect(res.statusCode).toBe(202);
      let job: { state: string; error?: string; warnings?: string[]; restartRequired?: boolean } = { state: 'running' };
      // The crawler waits delayMs (300 ms) after each of the four pages, so the job needs about 1.5 s.
      for (let i = 0; i < 400 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await server.inject({ method: 'GET', url: '/api/setup/job/' + res.json().jobId, headers: { 'x-admin-token': TOKEN } })).json();
      }
      return { reply: res.json(), job, indexAll };
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('builds a first index despite a broken menu link, and reports the broken URL as a warning', async () => {
    const { reply, job, indexAll } = await applyBrokenMenuSite({ indexedPoints: async () => 0 });
    expect(reply.restartRequired).toBe(true);
    expect(reply.message).toMatch(/перезапустіть сервер/);
    expect(job.state).toBe('done');
    expect(job.restartRequired).toBe(true);
    expect(indexAll).toHaveBeenCalledTimes(1);
    expect(job.warnings?.join('\n')).toContain('/broken');
  });

  it('refuses a rebuild of a live index when a menu link is broken, and names the broken URL', async () => {
    const { job, indexAll } = await applyBrokenMenuSite({ indexedPoints: async () => 42 });
    expect(indexAll).not.toHaveBeenCalled();
    expect(job.state).toBe('error');
    expect(job.error).toContain('https://example.com/broken');
  });

  it('treats a missing collection (404) as a first build and goes on', async () => {
    const { job, indexAll } = await applyBrokenMenuSite({
      indexedPoints: async () => {
        throw Object.assign(new Error('Not found'), { status: 404 });
      },
    });
    expect(job.state).toBe('done');
    expect(indexAll).toHaveBeenCalledTimes(1);
  });

  it('does not take a "not found" text without a 404 status for a missing collection', async () => {
    const { job, indexAll } = await applyBrokenMenuSite({
      indexedPoints: async () => {
        throw new Error('502 Bad Gateway: <title>404 Not Found</title>');
      },
    });
    expect(indexAll).not.toHaveBeenCalled();
    expect(job.state).toBe('error');
  });

  it('treats any other failure of the index probe as an existing index (fail-closed)', async () => {
    const { job, indexAll } = await applyBrokenMenuSite({
      indexedPoints: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:6333');
      },
    });
    expect(indexAll).not.toHaveBeenCalled();
    expect(job.state).toBe('error');
  });

  // --- Closing after the first successful apply ---

  it('closes the wizard after a successful apply: scan, pack and apply answer 410, the job poll still answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-closing-'));
    const { server } = await wizardServer(dir);
    noSitemapSite();
    try {
      const { job, jobId } = await scanThenApply(server, dir);
      expect(job.state).toBe('done');
      const flag = join(dir, 'auth', 'setup-closed.json');
      expect(JSON.parse(readFileSync(flag, 'utf8'))).toMatchObject({ job_id: jobId, by: 'token' });

      // The 410 comes before the token check, so a wrong token is refused the same way.
      const headers = { 'x-admin-token': TOKEN };
      const writes = [
        ['/api/setup/scan', { url: 'https://example.com/' }],
        ['/api/setup/pack', { url: 'https://example.com/', name: 'Демо' }],
        ['/api/setup/apply', { url: 'https://example.com/', name: 'Демо', force: true }],
      ] as const;
      for (const [url, payload] of writes) {
        const res = await server.inject({ method: 'POST', url, headers, payload });
        expect(res.statusCode).toBe(410);
        expect(res.json().error).toBe('setup_closed');
        expect(res.json().message).toContain('setup-closed.json');
        // The answer goes out before any access check, so it must not reveal the server's paths.
        expect(res.json().message).not.toContain(dir);
      }
      const wrong = await server.inject({ method: 'POST', url: '/api/setup/scan', headers: { 'x-admin-token': 'guess' }, payload: { url: 'https://example.com/' } });
      expect(wrong.statusCode).toBe(410);

      const poll = await server.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers });
      expect(poll.statusCode).toBe(200);
      expect(poll.json().state).toBe('done');
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopens the wizard when the closing file is deleted, without a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-reopen-'));
    const { server } = await wizardServer(dir);
    noSitemapSite();
    try {
      await scanThenApply(server, dir);
      rmSync(join(dir, 'auth', 'setup-closed.json'));
      const scan = await server.inject({ method: 'POST', url: '/api/setup/scan', headers: { 'x-admin-token': TOKEN }, payload: { url: 'https://example.com/' } });
      expect(scan.statusCode).toBe(200);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failed apply does not close the wizard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-failed-'));
    const server = Fastify({ logger: false });
    await registerSetupRoutes(server, {
      policy: tokenPolicy(TOKEN),
      storage: storageAt(dir),
      indexer: { indexAll: (async () => {
        throw new Error('index is down');
      }) as never },
    });
    await server.ready();
    noSitemapSite();
    try {
      const { job } = await scanThenApply(server, dir);
      expect(job.state).toBe('error');
      expect(existsSync(join(dir, 'auth', 'setup-closed.json'))).toBe(false);
      const scan = await server.inject({ method: 'POST', url: '/api/setup/scan', headers: { 'x-admin-token': TOKEN }, payload: { url: 'https://example.com/' } });
      expect(scan.statusCode).toBe(200);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a closing flag that cannot be written is logged and the job stays done', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-noflag-'));
    // The auth folder is a plain file, so the flag cannot be created inside it.
    writeFileSync(join(dir, 'auth'), 'not a folder');
    const { server } = await wizardServer(dir);
    noSitemapSite();
    try {
      const { job } = await scanThenApply(server, dir);
      expect(job.state).toBe('done');
      expect(existsSync(join(dir, 'auth', 'setup-closed.json'))).toBe(false);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records the signed-in user in the closing flag when a session did the apply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'setup-session-'));
    const store = new AuthStore(join(dir, 'auth', 'users.json'), join(dir, 'auth', 'audit.log'));
    store.bootstrap({ email: 'owner@example.com', password: 'correct horse battery' });
    const sessions = new SessionStore(12);
    const owner = store.verify('owner@example.com', 'correct horse battery');
    const cookie = `assistant_session=${sessions.create(owner!.id).token}`;
    const indexAll = vi.fn(async (docs: unknown[]) => ({ documents: docs.length, chunks: docs.length, errors: 0 }));
    const server = Fastify({ logger: false });
    await registerSetupRoutes(server, {
      policy: { auth: { store, sessions, ttlHours: 12, secureCookie: false }, token: undefined, allowToken: false, allowedOrigins: [] },
      storage: storageAt(dir),
      indexer: { indexAll: indexAll as never },
    });
    await server.ready();
    noSitemapSite();
    try {
      const applied = await server.inject({
        method: 'POST',
        url: '/api/setup/apply',
        headers: { cookie, origin: 'http://localhost:80' },
        payload: { url: 'https://example.com/', name: 'Демо', force: true, useSitemap: false },
      });
      expect(applied.statusCode).toBe(202);
      const jobId = applied.json().jobId as string;
      let job: { state: string } = { state: 'running' };
      for (let i = 0; i < 200 && job.state === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = (await server.inject({ method: 'GET', url: '/api/setup/job/' + jobId, headers: { cookie } })).json();
      }
      expect(job.state).toBe('done');
      expect(JSON.parse(readFileSync(join(dir, 'auth', 'setup-closed.json'), 'utf8'))).toMatchObject({ by: 'session:owner@example.com' });
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
