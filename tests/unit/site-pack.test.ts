import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSitePack, createSitePack, deriveSiteId, parseSitePack, PACK_DEFAULTS, readSitePack, writeSitePack } from '../../src/site/pack.js';
import { scanSite } from '../../src/site/scan.js';
import { outboundDefaults } from '../../src/http/outbound.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-pack-'));
  dirs.push(dir);
  return dir;
}

const knowledge = {
  sources: [{ type: 'files', path: './data/knowledge' }],
  html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
  documents: {},
  exclude: [],
  sourceTypes: [],
  hubPages: [],
  sectionTypes: [],
};

describe('site pack', () => {
  it('exports and imports a validated pack', () => {
    const dir = tempDir();
    const siteFile = join(dir, 'site.json');
    const knowledgeFile = join(dir, 'knowledge.json');
    writeFileSync(siteFile, JSON.stringify({ id: 'demo', name: 'Demo' }), 'utf8');
    writeFileSync(knowledgeFile, JSON.stringify(knowledge), 'utf8');

    const pack = createSitePack(siteFile, knowledgeFile);
    const out = join(dir, 'pack.json');
    writeSitePack(out, pack);
    const loaded = readSitePack(out);
    expect(loaded.site.id).toBe('demo');
    expect(loaded.knowledge.sources[0]!.type).toBe('files');
  });

  it('rejects an unknown schema version', () => {
    expect(() => parseSitePack({ schemaVersion: 99, site: { id: 'demo', name: 'Demo' }, knowledge })).toThrow(/schemaVersion/);
  });

  it('rejects an invalid knowledge config inside a pack', () => {
    expect(() => parseSitePack({ schemaVersion: 1, site: { id: 'demo', name: 'Demo' }, knowledge: { sources: [] } })).toThrow(/Invalid knowledge config/);
  });
});

describe('site pack creator (step 2.4: one creator for the wizard and the CLI)', () => {
  it('derives the id from the hostname: lowercase, no port, at most 63 characters', () => {
    expect(deriveSiteId('Example.COM')).toBe('example-com');
    expect(deriveSiteId('localhost')).toBe('localhost');
    expect(deriveSiteId('a')).toBe('site');
    expect(deriveSiteId('x'.repeat(80))).toBe('x'.repeat(63));
    expect(deriveSiteId('a.'.repeat(40) + 'b')).not.toMatch(/-$/);
  });

  it('builds a valid pack with the shared defaults and without a port in the id', () => {
    const pack = buildSitePack({ url: 'https://Example.org:8443/start', useSitemap: false });
    expect(pack.schemaVersion).toBe(1);
    expect(typeof pack.exportedAt).toBe('string');
    expect(pack.site).toMatchObject({ id: 'example-org', name: 'example.org:8443', locale: PACK_DEFAULTS.locale, domains: ['example.org:8443'] });
    expect(pack.knowledge.defaultLanguage).toBe('uk');
    expect(pack.knowledge.sources[0]).toMatchObject({
      type: 'crawler',
      startUrl: 'https://example.org:8443/start',
      useSitemap: false,
      maxPages: PACK_DEFAULTS.maxPages,
      delayMs: PACK_DEFAULTS.delayMs,
    });
    expect(pack.knowledge.documents.allowedHosts).toEqual(['example.org:8443']);
  });

  it('takes explicit options over the defaults', () => {
    const pack = buildSitePack({ url: 'https://example.com/', id: 'my-site', name: 'My site', locale: 'en-US', maxPages: 40, useSitemap: true });
    expect(pack.site).toMatchObject({ id: 'my-site', name: 'My site', locale: 'en-US' });
    expect(pack.knowledge.defaultLanguage).toBe('en');
    expect(pack.knowledge.sources[0]).toMatchObject({ maxPages: 40, useSitemap: true });
  });

  it('refuses an id the site schema does not accept', () => {
    expect(() => buildSitePack({ url: 'https://example.com/', id: 'A', useSitemap: false })).toThrow(/Invalid site config/);
  });
});

describe('scanSite', () => {
  const realOutbound = outboundSnapshot();
  afterEach(() => {
    Object.assign(outboundDefaults, realOutbound);
  });

  /** A fake site on the outbound client: every name resolves to a public address, every request goes to `serve`. */
  function fakeSite(serve: (href: string) => Response) {
    outboundDefaults.resolve = publicResolve;
    outboundDefaults.transport = async (url: string) => serve(url);
  }

  it('keeps same-host links, drops assets and adds sitemap entries', async () => {
    fakeSite((href) => {
      if (href.endsWith('/sitemap.xml')) {
        return new Response('<urlset><url><loc>https://example.com/from-sitemap</loc></url></urlset>', { status: 200 });
      }
      return new Response(
        '<html><head><title>Demo</title></head><body><main>' +
          '<a href="/about">About</a><a href="/logo.png">Logo</a><a href="https://other.test/x">Other</a>' +
          '</main></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    });
    const result = await scanSite('https://example.com/');
    expect(result.title).toBe('Demo');
    expect(result.links).toContain('https://example.com/about');
    expect(result.links).toContain('https://example.com/from-sitemap');
    expect(result.links.some((link) => link.endsWith('.png'))).toBe(false);
    expect(result.links.some((link) => link.includes('other.test'))).toBe(false);
  });

  it('reports a sitemap only when it holds entries, so a soft 404 is not mistaken for one', async () => {
    const page = '<html><head><title>Demo</title></head><body><main><a href="/about">About</a></main></body></html>';
    fakeSite(() => {
      // A soft 404 or an SPA fallback: 200, but HTML instead of a sitemap.
      return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
    });
    const result = await scanSite('https://example.com/');
    // Reporting "found" here would make the crawler call the source incomplete, and the setup
    // wizard then refuses to index the site at all.
    expect(result.sitemapFound).toBe(false);
    expect(result.warnings.some((w) => w.includes('no <loc> entries'))).toBe(true);
    expect(result.links).toContain('https://example.com/about');
  });

  it('reports a sitemap that holds entries', async () => {
    fakeSite((href) => {
      if (href.endsWith('/sitemap.xml')) {
        return new Response('<urlset><url><loc>https://example.com/a</loc></url></urlset>', { status: 200 });
      }
      return new Response('<html><head><title>Demo</title></head><body><main></main></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    const result = await scanSite('https://example.com/');
    expect(result.sitemapFound).toBe(true);
  });
});
