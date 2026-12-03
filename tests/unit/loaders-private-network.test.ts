import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentsConfigSchema } from '../../src/config/knowledge.js';
import { outboundDefaults, type Resolver } from '../../src/http/outbound.js';
import { crawlSite } from './support/loaders.js';
import { LinkedDocuments } from '../../src/knowledge/loaders/linked-documents.js';
import { crawlerSource, loaderContext, outboundSnapshot, publicResolve, serve } from './support/fixtures.js';

vi.mock('../../src/knowledge/pdf.js', () => ({
  extractPdfText: vi.fn(async () => ({
    title: 'Положення',
    content: 'Положення про порядок роботи кафедри, достатньо тексту для індексації.',
    pages: 1,
    textPages: 1,
  })),
}));

const page = `<html lang="uk"><head><title>Головна</title></head><body><main><p>${'текст '.repeat(20)}</p></main></body></html>`;

/** Every name resolves to a public address, except the ones listed. */
const resolvesTo = (addresses: Record<string, string>): Resolver => async (hostname) => [{ address: addresses[hostname] ?? '93.184.216.34', family: 4 }];

/** Answers every request with a PDF and records the URLs asked for. */
function recordingTransport(): string[] {
  const requested: string[] = [];
  outboundDefaults.transport = async (url: string) => {
    requested.push(url);
    return new Response('%PDF-1.4 test', { status: 200, headers: { 'content-type': 'application/pdf' } });
  };
  return requested;
}

const cacheDirs: string[] = [];
async function cacheDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-private-'));
  cacheDirs.push(dir);
  return dir;
}

/** Linked documents for the site, with the given hosts allowed as PDF hosts. */
function documentsFor(dir: string, allowedHosts: string[], overrides: Record<string, unknown> = {}): LinkedDocuments {
  const base = loaderContext();
  const config = { ...base.config, documents: documentsConfigSchema.parse({ cacheDir: dir, delayMs: 0, allowedHosts, ...overrides }) };
  return new LinkedDocuments(config.documents, { ...base, config });
}

afterAll(async () => {
  await Promise.all(cacheDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('private networks', () => {
  const realOutbound = outboundSnapshot();
  beforeEach(() => {
    outboundDefaults.resolve = publicResolve;
  });
  afterEach(() => {
    Object.assign(outboundDefaults, realOutbound);
  });

  describe('crawler', () => {
    it('without allowPrivateNetworks, a loopback site is refused: no request reaches it, and the crawl is incomplete', async () => {
      const site = await serve(() => ({ '/': { body: page } }));
      try {
        const result = await crawlSite(crawlerSource(`${site.origin}/`, { allowPrivateNetworks: false }), loaderContext());
        expect(site.requests).toEqual([]);
        expect(result.documents).toEqual([]);
        expect(result.incomplete).toEqual([expect.stringMatching(/1 of 1 pages failed to load/)]);
      } finally {
        await site.close();
      }
    });

    it('with allowPrivateNetworks, the same loopback site is read', async () => {
      const site = await serve(() => ({ '/': { body: page } }));
      try {
        const result = await crawlSite(crawlerSource(`${site.origin}/`, { allowPrivateNetworks: true }), loaderContext());
        expect(site.requests).toEqual(['/']);
        expect(result.documents).toHaveLength(1);
        expect(result.incomplete).toEqual([]);
      } finally {
        await site.close();
      }
    });
  });

  describe('crawler trust stays on the start origin', () => {
    it('a sitemap index on a trusted loopback site cannot send the crawler to another host or port', async () => {
      const canary = await serve(() => ({ '/child.xml': { type: 'application/xml', body: '<urlset></urlset>' } }));
      const canaryPort = new URL(canary.origin).port;
      const index = (origin: string) =>
        `<sitemapindex><sitemap><loc>http://localhost:${canaryPort}/child.xml</loc></sitemap>` +
        `<sitemap><loc>http://127.0.0.1:${canaryPort}/child.xml</loc></sitemap>` +
        `<sitemap><loc>${origin}/own.xml</loc></sitemap></sitemapindex>`;
      const site = await serve((origin) => ({
        '/': { body: page },
        '/sitemap.xml': { type: 'application/xml', body: index(origin) },
        '/own.xml': { type: 'application/xml', body: `<urlset><url><loc>${origin}/</loc></url></urlset>` },
      }));
      try {
        const result = await crawlSite(crawlerSource(`${site.origin}/`, { allowPrivateNetworks: true, useSitemap: true }), loaderContext());
        expect(canary.requests).toEqual([]);
        expect(site.requests).toContain('/own.xml');
        expect(result.incomplete).toEqual(expect.arrayContaining([expect.stringMatching(/localhost:\d+\/child\.xml .* another host/)]));
      } finally {
        await site.close();
        await canary.close();
      }
    });

    it('allowedHosts of a trusted source get the full block-list', async () => {
      const other = await serve(() => ({ '/x': { body: page } }));
      const otherHost = new URL(other.origin).host;
      const site = await serve(() => ({ '/': { body: `<html><body><main><a href="${other.origin}/x">x</a>${'текст '.repeat(20)}</main></body></html>` } }));
      try {
        const result = await crawlSite(crawlerSource(`${site.origin}/`, { allowPrivateNetworks: true, allowedHosts: [otherHost] }), loaderContext());
        expect(other.requests).toEqual([]);
        expect(result.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ source: `${other.origin}/x` })]));
      } finally {
        await site.close();
        await other.close();
      }
    });
  });

  describe('linked PDFs', () => {
    it('a PDF on a host that resolves to a private address is not downloaded', async () => {
      outboundDefaults.resolve = resolvesTo({ 'files.site.test': '10.0.0.1' });
      const requested = recordingTransport();
      const linked = documentsFor(await cacheDir(), ['files.site.test']);
      linked.add('https://files.site.test/polozhennia.pdf', 'Положення', 'https://site.test/novyny/', '/novyny/');

      const result = await linked.load();

      expect(requested).toEqual([]);
      expect(result.documents).toEqual([]);
      expect(result.skipped).toEqual([
        expect.objectContaining({ source: 'https://files.site.test/polozhennia.pdf', reason: expect.stringMatching(/^download failed: /) }),
      ]);
      // A refused address is not a file that is gone: the source is incomplete, so an update keeps the document.
      expect(result.incomplete).toEqual([expect.stringMatching(/^https:\/\/files\.site\.test\/polozhennia\.pdf: /)]);
    });

    it('trustPrivateHost lets a PDF of that host, linked from a page of the same host, be read from a private address', async () => {
      outboundDefaults.resolve = resolvesTo({ 'site.test': '10.0.0.1' });
      const requested = recordingTransport();
      const linked = documentsFor(await cacheDir(), []);
      linked.trustPrivateHost('site.test');
      linked.add('https://site.test/files/polozhennia.pdf', 'Положення', 'https://site.test/novyny/', '/novyny/');

      const result = await linked.load();

      expect(requested).toEqual(['https://site.test/files/polozhennia.pdf']);
      expect(result.documents).toHaveLength(1);
      expect(result.skipped).toEqual([]);
    });

    it('trustPrivateHost does not extend to other hosts, nor to a page of another host', async () => {
      outboundDefaults.resolve = resolvesTo({ 'site.test': '10.0.0.1', 'files.site.test': '10.0.0.1' });
      const requested = recordingTransport();
      const linked = documentsFor(await cacheDir(), ['files.site.test', 'site.test']);
      linked.trustPrivateHost('site.test');
      // Another host of the same site, named in allowedHosts: not the trusted host.
      linked.add('https://files.site.test/a.pdf', 'A', 'https://site.test/novyny/', '/novyny/');
      // The trusted host's PDF, but linked from a page of another host: the link does not come from the trusted site.
      linked.add('https://site.test/b.pdf', 'B', 'https://other.test/page/', '/page/');

      const result = await linked.load();

      expect(requested).toEqual([]);
      expect(result.documents).toEqual([]);
      expect(result.skipped.map((s) => s.source).sort()).toEqual(['https://files.site.test/a.pdf', 'https://site.test/b.pdf']);
    });

    // The status decides whether a file is gone, not the wording of the error: a 404 or 410 removes the
    // document, any other failure keeps it by making the source incomplete.
    it('a PDF answering 404 or 410 is gone and does not make the source incomplete; another status does', async () => {
      outboundDefaults.transport = async (url: string) => new Response('', { status: url.includes('gone') ? 410 : 503 });
      const linked = documentsFor(await cacheDir(), []);
      linked.add('https://site.test/gone.pdf', 'Старе', 'https://site.test/novyny/', '/novyny/');
      linked.add('https://site.test/busy.pdf', 'Зайняте', 'https://site.test/novyny/', '/novyny/');

      const result = await linked.load();

      expect(result.skipped.map((s) => s.reason).sort()).toEqual(['download failed: HTTP 410', 'download failed: HTTP 503']);
      expect(result.incomplete).toEqual([expect.stringMatching(/^https:\/\/site\.test\/busy\.pdf: HTTP 503$/)]);
    });

    it('a PDF over maxFileMb is refused with the size in the message, and the source is incomplete', async () => {
      outboundDefaults.transport = async () => new Response(`%PDF-1.4 ${'x'.repeat(4096)}`, { status: 200, headers: { 'content-type': 'application/pdf' } });
      const linked = documentsFor(await cacheDir(), [], { maxFileMb: 0.001 });
      linked.add('https://site.test/big.pdf', 'Великий', 'https://site.test/novyny/', '/novyny/');

      const result = await linked.load();

      expect(result.documents).toEqual([]);
      expect(result.skipped).toEqual([expect.objectContaining({ reason: 'download failed: larger than 0.001 MB' })]);
      expect(result.incomplete).toEqual([expect.stringMatching(/^https:\/\/site\.test\/big\.pdf: larger than 0\.001 MB$/)]);
    });
  });
});
