import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { documentsConfigSchema, sourceConfigSchema, type IndexingConfig, type SourceConfig } from '../../src/config/knowledge.js';
import { outboundDefaults } from '../../src/http/outbound.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { crawlSite } from './support/loaders.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type CrawlerSource = Extract<SourceConfig, { type: 'crawler' }>;

const config = {
  defaultLanguage: 'uk',
  minContentChars: 20,
  sources: [],
  html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
  documents: documentsConfigSchema.parse({}),
  exclude: [],
  sourceTypes: [],
  sectionTypes: [],
  hubPages: [],
  manualDir: join(tmpdir(), 'minoru-no-manual'),
  defaultSourceType: 'page',
} satisfies IndexingConfig;

const ctx = () => ({ config, classifier: new UrlClassifier([], [], 'page') });

const html = (title: string, links = '') =>
  `<html lang="uk"><head><title>${title}</title></head><body><main><p>${'текст '.repeat(20)}</p>${links}</main></body></html>`;

/** A crawl of https://site.test/ with the given pages; every requested URL is recorded. */
function stubSite(pages: Record<string, string>): string[] {
  const requested: string[] = [];
  outboundDefaults.transport = async (url: string) => {
    const href = url;
    requested.push(href);
    const body = pages[href];
    return body
      ? new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })
      : new Response('', { status: 404 });
  };
  return requested;
}

const crawl = (overrides: Record<string, unknown>): CrawlerSource & { startUrl: string } =>
  sourceConfigSchema.parse({
    type: 'crawler',
    startUrl: 'https://site.test/',
    useSitemap: false,
    maxPages: 10,
    delayMs: 0,
    timeoutMs: 5000,
    ...overrides,
  }) as CrawlerSource & { startUrl: string };

describe('crawler allowedHosts', () => {
  const realOutbound = outboundSnapshot();
  beforeEach(() => {
    outboundDefaults.resolve = publicResolve;
  });
  afterEach(() => {
    Object.assign(outboundDefaults, realOutbound);
  });

  it('a start page that redirects to www keeps its plain id, and host patterns ignore case', async () => {
    outboundDefaults.transport = async (url: string) => {
      if (url === 'https://site.test/') return new Response(null, { status: 301, headers: { location: 'https://www.site.test/' } });
      const page = url === 'https://www.site.test/' ? html('Головна', '<a href="https://Blog.site.test/a/">a</a>') : html('Блог');
      return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
    };

    const result = await crawlSite(crawl({ allowedHosts: ['BLOG.Site.Test'] }), ctx());

    expect(result.documents.map((d) => d.document_id).sort()).toEqual(['blog.site.test/a', 'home']);
  });

  it('a link to an allowed host is followed, and its page keeps the host in its id and URL', async () => {
    const requested = stubSite({
      'https://site.test/': html('Головна', '<a href="/about/">Про нас</a><a href="https://blog.site.test/news/">Новини</a><a href="https://evil.test/x/">зовнішнє</a>'),
      'https://site.test/about/': html('Про нас'),
      'https://blog.site.test/news/': html('Новини', '<a href="https://blog.site.test/about/">про нас у блозі</a>'),
      'https://blog.site.test/about/': html('Блог: про нас'),
      'https://evil.test/x/': html('Чуже'),
    });

    const result = await crawlSite(crawl({ allowedHosts: ['blog.site.test'] }), ctx());

    expect(requested).toContain('https://blog.site.test/news/');
    expect(requested).not.toContain('https://evil.test/x/');
    // The same path on both hosts stays two documents: "about" and "blog.site.test/about".
    expect(result.documents.map((d) => d.document_id).sort()).toEqual(['about', 'blog.site.test/about', 'blog.site.test/news', 'home']);
    expect(result.documents.find((d) => d.document_id === 'blog.site.test/news')).toMatchObject({
      url: 'https://blog.site.test/news/',
    });
    expect(result.documents.find((d) => d.document_id === 'about')).toMatchObject({ url: '/about/' });
  });

  it('without allowedHosts, a link to another host is not followed', async () => {
    const requested = stubSite({
      'https://site.test/': html('Головна', '<a href="https://blog.site.test/news/">Новини</a>'),
      'https://blog.site.test/news/': html('Новини'),
    });

    const result = await crawlSite(crawl({ allowedHosts: [] }), ctx());

    expect(requested).toEqual(['https://site.test/']);
    expect(result.documents.map((d) => d.document_id)).toEqual(['home']);
  });

  it('"*.site.test" follows subdomains and the apex, but not look-alike hosts', async () => {
    const requested = stubSite({
      'https://site.test/': html('Головна', '<a href="https://news.site.test/x/">Новини</a><a href="https://notsite.test/y/">ні</a><a href="https://site.test.evil.test/z/">підроблений</a>'),
      'https://news.site.test/x/': html('Новини'),
      'https://notsite.test/y/': html('Чуже'),
      'https://site.test.evil.test/z/': html('Підроблений'),
    });

    const result = await crawlSite(crawl({ allowedHosts: ['*.site.test'] }), ctx());

    expect(requested).toContain('https://news.site.test/x/');
    expect(requested).not.toContain('https://notsite.test/y/');
    expect(requested).not.toContain('https://site.test.evil.test/z/');
    expect(result.documents.map((d) => d.document_id).sort()).toEqual(['home', 'news.site.test/x']);
  });
});
