import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { documentsConfigSchema, type IndexingConfig } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { crawlSite } from './support/loaders.js';
import { loadDocuments } from '../../src/knowledge/loaders/index.js';
import { loadFiles } from './support/loaders.js';
import { loadHtmlDir } from './support/loaders.js';
import { loadManual } from './support/loaders.js';
import { outboundDefaults } from '../../src/http/outbound.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';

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
  manualDir: join(tmpdir(), "minoru-no-manual"),
  defaultSourceType: 'page',
} satisfies IndexingConfig;

const ctx = () => ({ config, classifier: new UrlClassifier([], [], 'page') });
const absent = (prefix: string) => join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const html = (title: string, extra = '') =>
  `<html lang="uk"><head><title>${title}</title></head><body><main><p>${'текст '.repeat(20)}</p>${extra}</main></body></html>`;
const page = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });

const crawler = {
  type: 'crawler' as const,
  enabled: true,
  startUrl: 'https://site.test/',
  startUrls: [] as string[],
  allowedHosts: [] as string[],
  absoluteUrls: false,
  followLinks: true,
  useSitemap: false,
  maxPages: 1,
  delayMs: 0,
  timeoutMs: 5000,
  userAgent: 'test',
  allowPrivateNetworks: false,
};

/**
 * A source that could not be read in full must say so: otherwise its documents look deleted and
 * the next "knowledge:update" prunes them from a healthy index.
 */
describe('incomplete sources', () => {
  const realOutbound = outboundSnapshot();
  beforeEach(() => {
    outboundDefaults.resolve = publicResolve;
  });
  afterEach(() => {
    Object.assign(outboundDefaults, realOutbound);
  });

  it('files: reports a missing directory instead of returning silently', async () => {
    const result = await loadFiles({ type: 'files', enabled: true, path: absent('no-files') }, ctx());
    expect(result.incomplete).toHaveLength(1);
    expect(result.incomplete[0]).toMatch(/directory not found/);
  });

  it('files: a readable directory stays complete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-'));
    try {
      await writeFile(join(dir, 'a.txt'), 'Достатньо тексту щоб пройти мінімальний порог довжини контенту.');
      const result = await loadFiles({ type: 'files', enabled: true, path: dir }, ctx());
      expect(result.incomplete).toEqual([]);
      expect(result.documents).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('html-dir: reports a missing directory', async () => {
    const result = await loadHtmlDir({ type: 'html-dir', enabled: true, path: absent('no-mirror') }, ctx());
    expect(result.incomplete).toHaveLength(1);
  });

  it('crawler: a site answering with errors is incomplete, not emptied', async () => {
    const links = Array.from({ length: 10 }, (_, i) => `<a href="/p${i}/">p${i}</a>`).join('');
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href.endsWith('/sitemap.xml')) return new Response('', { status: 404 });
      if (href === 'https://site.test/') return page(html('Головна', links));
      return new Response('boom', { status: 503 });
    };

    const result = await crawlSite({ ...crawler, maxPages: 11 }, ctx());
    expect(result.incomplete).toEqual([expect.stringMatching(/10 of 11 pages failed to load/)]);
  });

  // Below the 20% share a 503 page used to pass as "removed from the site", and a rebuild dropped it.
  const oneBadPage = (status: number) => {
    const links = Array.from({ length: 10 }, (_, i) => `<a href="/p${i}/">p${i}</a>`).join('');
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href.endsWith('/sitemap.xml')) return new Response('', { status: 404 });
      if (href === 'https://site.test/') return page(html('Головна', links));
      if (href === 'https://site.test/p3/') return new Response('', { status });
      return page(html('Сторінка'));
    };
  };

  it('crawler: one page answering 503 makes the crawl incomplete and names the page', async () => {
    oneBadPage(503);
    const result = await crawlSite({ ...crawler, maxPages: 11 }, ctx());
    expect(result.incomplete).toEqual([expect.stringMatching(/1 page\(s\) temporarily unavailable: https:\/\/site\.test\/p3\/ \(HTTP 503\)/)]);
  });

  it('crawler: one page answering 404 is a removed page, and the crawl stays complete', async () => {
    oneBadPage(404);
    const result = await crawlSite({ ...crawler, maxPages: 11 }, ctx());
    expect(result.incomplete).toEqual([]);
    expect(result.documents).toHaveLength(10);
  });

  it('crawler: a healthy crawl stays complete', async () => {
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      return href.endsWith('/sitemap.xml') ? new Response('', { status: 404 }) : page(html('Сторінка'));
    };

    const result = await crawlSite(crawler, ctx());
    expect(result.incomplete).toEqual([]);
    expect(result.documents).toHaveLength(1);
  });

  // Two department sites both serve "/specialties-educational-programs/"; with the path alone as the
  // id the second page was dropped as a duplicate.
  it('crawler: a page from another site keeps its host in the id', async () => {
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      return href.endsWith('/sitemap.xml') ? new Response('', { status: 404 }) : page(html('Програми'));
    };
    const result = await crawlSite({ ...crawler, startUrl: 'https://corropt.site.test/specialties/', absoluteUrls: true }, ctx());
    expect(result.documents[0]).toMatchObject({
      document_id: 'corropt.site.test/specialties',
      url: 'https://corropt.site.test/specialties/',
    });
  });

  it('crawler: a source with followLinks off does not queue linked PDFs', async () => {
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href.endsWith('/sitemap.xml')) return new Response('', { status: 404 });
      return page(html('Програми', '<a href="/self-assessment.pdf">Самоаналіз</a>'));
    };
    const queued: string[] = [];
    const withDocs = () => ({ ...ctx(), documents: { add: (href: string) => queued.push(href) } as never });
    await crawlSite({ ...crawler, followLinks: false }, withDocs());
    expect(queued).toEqual([]);
    await crawlSite({ ...crawler, followLinks: true }, withDocs());
    expect(queued).toEqual(['/self-assessment.pdf']);
  });

  it('loadDocuments crawls every startUrls entry on its own', async () => {
    const seen: string[] = [];
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href.endsWith('/sitemap.xml')) return new Response('', { status: 404 });
      seen.push(href);
      return page(html(`Сторінка ${new URL(href).host}`));
    };
    const { documents } = await loadDocuments({
      ...config,
      documents: { ...config.documents, followLinks: false },
      sources: [{ ...crawler, startUrl: undefined, absoluteUrls: true, startUrls: ['https://a.site.test/programs/', 'https://b.site.test/programs/'] }],
    });
    expect(seen).toEqual(['https://a.site.test/programs/', 'https://b.site.test/programs/']);
    expect(documents.map((d) => d.document_id).sort()).toEqual(['a.site.test/programs', 'b.site.test/programs']);
  });

  it('crawler: an empty sitemap is incomplete when one was requested', async () => {
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      return href.endsWith('/sitemap.xml') ? new Response('', { status: 404 }) : page(html('Сторінка'));
    };

    const result = await crawlSite({ ...crawler, useSitemap: true }, ctx());
    expect(result.incomplete).toEqual([expect.stringMatching(/sitemap has no entries/)]);
  });

  // The sitemap index is cut at 50 children: the pages behind the rest are unknown, not deleted.
  it('crawler: a sitemap index over the child limit is reported as incomplete', async () => {
    const children = Array.from({ length: 51 }, (_, i) => `<sitemap><loc>https://site.test/s${i}.xml</loc></sitemap>`).join('');
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href === 'https://site.test/sitemap.xml') return new Response(`<sitemapindex>${children}</sitemapindex>`, { status: 200 });
      const child = /\/s(\d+)\.xml$/.exec(href);
      if (child) return new Response(`<urlset><url><loc>https://site.test/p${child[1]}/</loc></url></urlset>`, { status: 200 });
      return page(html('Сторінка'));
    };

    const result = await crawlSite({ ...crawler, useSitemap: true, maxPages: 1 }, ctx());
    expect(result.incomplete).toEqual(expect.arrayContaining([expect.stringMatching(/51 sitemaps, only the first 50 are read/)]));
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/51 sitemaps, only the first 50 are read/)]));
  });

  // The page cap leaves the rest of the site unvisited: like a capped sitemap, that is incomplete,
  // so an update does not prune the pages behind the cap.
  it('crawler: reaching maxPages with URLs still queued is incomplete, and says how many', async () => {
    const links = ['/a/', '/b/', '/c/'].map((p) => `<a href="${p}">${p}</a>`).join('');
    outboundDefaults.transport = async (url: string) => {
      const href = url;
      if (href.endsWith('/sitemap.xml')) return new Response('', { status: 404 });
      return href === 'https://site.test/' ? page(html('Головна', links)) : page(html('Сторінка'));
    };

    const result = await crawlSite({ ...crawler, maxPages: 2 }, ctx());
    expect(result.incomplete).toEqual([expect.stringMatching(/stopped at maxPages=2, 2 URLs not visited/)]);
    expect(result.warnings).toEqual([expect.stringMatching(/stopped at maxPages=2, 2 URLs not visited/)]);
  });

  // A manual record that cannot be read is in the admin's store but missing from the run: an update
  // must not prune its document, so the source is incomplete, as files.ts does for an unparseable file.
  it('manual: a record that cannot be parsed makes the source incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-manual-'));
    try {
      await mkdir(join(dir, 'records'));
      await writeFile(join(dir, 'records', 'rec-broken.json'), '{"id": "rec-broken", "title": ');
      await writeFile(
        join(dir, 'records', 'rec-good.json'),
        JSON.stringify({ id: 'rec-good', title: 'Оплата', questions: ['скільки коштує'], answer: 'Проживання коштує 1250 грн.' }),
      );
      const result = await loadManual(dir, ctx());
      expect(result.documents.map((d) => d.document_id)).toHaveLength(1);
      expect(result.incomplete).toEqual([expect.stringMatching(/^manual:records\/rec-broken\.json: /)]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('manual: a link snapshot that cannot be parsed makes the source incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-manual-links-'));
    try {
      await mkdir(join(dir, 'links'));
      await writeFile(join(dir, 'links', 'lnk-broken.json'), 'not json at all');
      const result = await loadManual(dir, ctx());
      expect(result.documents).toEqual([]);
      expect(result.incomplete).toEqual([expect.stringMatching(/^manual:links\/lnk-broken\.json: /)]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('manual: a healthy manual directory stays complete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-manual-ok-'));
    try {
      await mkdir(join(dir, 'records'));
      await writeFile(
        join(dir, 'records', 'rec-good.json'),
        JSON.stringify({ id: 'rec-good', title: 'Оплата', questions: ['скільки коштує'], answer: 'Проживання коштує 1250 грн.' }),
      );
      const result = await loadManual(dir, ctx());
      expect(result.incomplete).toEqual([]);
      expect(result.documents).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The file is there but its content is lost for this run: an update must not prune it as deleted.
  it('files: a file that cannot be parsed makes the source incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kn-'));
    try {
      await writeFile(join(dir, 'broken.json'), '{ не JSON');
      const result = await loadFiles({ type: 'files', enabled: true, path: dir }, ctx());
      expect(result.skipped).toEqual([expect.objectContaining({ source: 'files:broken.json' })]);
      expect(result.incomplete).toEqual([expect.stringMatching(/^files:broken\.json: /)]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
