import { afterEach, describe, expect, it } from 'vitest';
import { OutboundError } from '../../src/http/outbound.js';
import { discoverSitemap } from '../../src/knowledge/loaders/crawler.js';
import { crawlSite } from './support/loaders.js';
import { scanSite } from '../../src/site/scan.js';
import { cp1251, crawlerSource, loaderContext, serve, type TestServer } from './support/fixtures.js';

const ORIGIN = 'https://site.test';

/** A fetchText stand-in that serves a fixed map of URL to body and records every URL asked for. */
function fakeFetch(files: Record<string, string>) {
  const asked: string[] = [];
  const fetchText = async (url: string) => {
    asked.push(url);
    return files[url] ?? null;
  };
  return { fetchText, asked };
}

const urlset = (...locs: string[]) => `<urlset>${locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`;
const page = (title: string) =>
  `<html><head><title>${title}</title></head><body><main><p>${'Текст сторінки для перевірки обходу. '.repeat(2)}</p></main></body></html>`;

describe('discoverSitemap', () => {
  it('stops at /sitemap.xml when it has entries', async () => {
    const { fetchText, asked } = fakeFetch({ [`${ORIGIN}/sitemap.xml`]: urlset(`${ORIGIN}/a/`) });
    const found = await discoverSitemap(ORIGIN, fetchText, []);
    expect(found).toMatchObject({ url: `${ORIGIN}/sitemap.xml`, entries: [{ loc: `${ORIGIN}/a/` }] });
    expect(asked).toEqual([`${ORIGIN}/sitemap.xml`]);
  });

  it('tries robots.txt, /sitemap_index.xml and /wp-sitemap.xml in that order, and reports every URL when nothing is found', async () => {
    const { fetchText, asked } = fakeFetch({});
    const found = await discoverSitemap(ORIGIN, fetchText, []);
    expect(found.url).toBeUndefined();
    expect(found.entries).toEqual([]);
    expect(found.tried).toEqual([
      `${ORIGIN}/sitemap.xml`,
      `${ORIGIN}/robots.txt`,
      `${ORIGIN}/sitemap_index.xml`,
      `${ORIGIN}/wp-sitemap.xml`,
    ]);
    expect(asked).toEqual(found.tried);
  });

  it('follows the Sitemap: line of robots.txt that points into the same site, and never fetches another host', async () => {
    const { fetchText, asked } = fakeFetch({
      [`${ORIGIN}/robots.txt`]: `User-agent: *\nDisallow:\nSitemap: https://elsewhere.test/map.xml\nSitemap: ${ORIGIN}/custom/map.xml\n`,
      [`${ORIGIN}/custom/map.xml`]: urlset(`${ORIGIN}/c/`),
    });
    const found = await discoverSitemap(ORIGIN, fetchText, []);
    expect(found).toMatchObject({ url: `${ORIGIN}/custom/map.xml`, entries: [{ loc: `${ORIGIN}/c/` }] });
    expect(asked.some((url) => url.includes('elsewhere.test'))).toBe(false);
  });

  it('reads the child sitemaps of an index, and reports the index as the source', async () => {
    const { fetchText } = fakeFetch({
      [`${ORIGIN}/sitemap.xml`]: '',
      [`${ORIGIN}/wp-sitemap.xml`]: `<sitemapindex><sitemap><loc>${ORIGIN}/wp-sitemap-posts-page-1.xml</loc></sitemap></sitemapindex>`,
      [`${ORIGIN}/wp-sitemap-posts-page-1.xml`]: urlset(`${ORIGIN}/b/`),
    });
    const found = await discoverSitemap(ORIGIN, fetchText, []);
    expect(found).toMatchObject({ url: `${ORIGIN}/wp-sitemap.xml`, entries: [{ loc: `${ORIGIN}/b/` }] });
  });

  it('unwraps CDATA literally and XML-decodes plain loc values', async () => {
    const { fetchText } = fakeFetch({
      [`${ORIGIN}/sitemap.xml`]: urlset(`<![CDATA[${ORIGIN}/d/?a=1&b=2]]>`, `${ORIGIN}/e/?x=1&amp;y=2`),
    });
    const found = await discoverSitemap(ORIGIN, fetchText, []);
    expect(found.entries.map((e) => e.loc)).toEqual([`${ORIGIN}/d/?a=1&b=2`, `${ORIGIN}/e/?x=1&y=2`]);
  });
});

describe('crawler finds a sitemap that is not at /sitemap.xml', () => {
  const servers: TestServer[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  it('crawls the pages of /wp-sitemap.xml when that is the only sitemap the site has', async () => {
    const server = await serve((origin) => ({
      '/': { body: page('Головна') },
      '/a/': { body: page('Сторінка А') },
      '/b/': { body: page('Сторінка Б') },
      '/wp-sitemap.xml': { type: 'application/xml', body: `<sitemapindex><sitemap><loc>${origin}/wp-sitemap-posts-page-1.xml</loc></sitemap></sitemapindex>` },
      '/wp-sitemap-posts-page-1.xml': { type: 'application/xml', body: urlset(`${origin}/a/`, `${origin}/b/`) },
    }));
    servers.push(server);

    const result = await crawlSite(crawlerSource(`${server.origin}/`, { useSitemap: true }), loaderContext());
    expect(result.documents.map((d) => d.url).sort()).toEqual(['/', '/a/', '/b/']);
    expect(result.incomplete).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('honours a Sitemap: line of robots.txt', async () => {
    const server = await serve((origin) => ({
      '/': { body: page('Головна') },
      '/c/': { body: page('Сторінка В') },
      '/robots.txt': { type: 'text/plain', body: `User-agent: *\nSitemap: ${origin}/custom/map.xml\n` },
      '/custom/map.xml': { type: 'application/xml', body: urlset(`${origin}/c/`) },
    }));
    servers.push(server);

    const result = await crawlSite(crawlerSource(`${server.origin}/`, { useSitemap: true }), loaderContext());
    expect(result.documents.map((d) => d.url)).toContain('/c/');
    expect(server.requests).toContain('/custom/map.xml');
  });

  it('names every sitemap URL it tried when none exists, and stays incomplete', async () => {
    const server = await serve(() => ({ '/': { body: page('Головна') } }));
    servers.push(server);

    const result = await crawlSite(crawlerSource(`${server.origin}/`, { useSitemap: true }), loaderContext());
    expect(result.warnings).toEqual([expect.stringMatching(/no sitemap entries at .*wp-sitemap\.xml/)]);
    expect(result.incomplete).toEqual([expect.stringMatching(/sitemap has no entries/)]);
  });
});

describe('scanSite uses the same sitemap discovery', () => {
  const servers: TestServer[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  it('finds the child pages of a WordPress-style index and reports the sitemap as found', async () => {
    const server = await serve((origin) => ({
      '/': { body: page('Головна') },
      '/wp-sitemap.xml': { type: 'application/xml', body: `<sitemapindex><sitemap><loc>${origin}/wp-sitemap-posts-page-1.xml</loc></sitemap></sitemapindex>` },
      '/wp-sitemap-posts-page-1.xml': { type: 'application/xml', body: urlset(`${origin}/a/`) },
    }));
    servers.push(server);

    const result = await scanSite(`${server.origin}/`, { allowPrivateNetworks: true });
    expect(result.sitemapFound).toBe(true);
    expect(result.links).toContain(`${server.origin}/a/`);
    expect(result.warnings).toEqual([]);
  });

  it('a 200 HTML answer on /sitemap.xml is not a sitemap, and the warning says so', async () => {
    const server = await serve(() => ({ '/': { body: page('Головна') }, '/sitemap.xml': { body: page('Soft 404') } }));
    servers.push(server);

    const result = await scanSite(`${server.origin}/`, { allowPrivateNetworks: true });
    expect(result.sitemapFound).toBe(false);
    expect(result.warnings).toEqual([expect.stringMatching(/sitemap\.xml has no <loc> entries/)]);
  });

  it('decodes a windows-1251 start page for its title', async () => {
    const server = await serve(() => ({
      '/': {
        type: 'text/html; charset=windows-1251',
        body: Buffer.concat([
          Buffer.from('<html lang="uk"><head><title>', 'latin1'),
          Buffer.from(cp1251('Про нас')),
          Buffer.from('</title></head><body><main><p>Текст</p></main></body></html>', 'latin1'),
        ]),
      },
    }));
    servers.push(server);

    const result = await scanSite(`${server.origin}/`, { allowPrivateNetworks: true });
    expect(result.title).toBe('Про нас');
  });

  it('refuses a loopback start page without allowPrivateNetworks: the rejection is blocked_address and the server gets no request', async () => {
    const server = await serve(() => ({ '/': { body: page('Головна') } }));
    servers.push(server);

    const error = await scanSite(`${server.origin}/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OutboundError);
    expect((error as OutboundError).code).toBe('blocked_address');
    expect(server.requests).toEqual([]);
  });

  it('a sitemap that redirects to another private origin is not read: the scan says it is not reachable', async () => {
    const server = await serve((origin) => ({
      '/': { body: page('Головна') },
      // localhost is another origin than the start page, so the redirect is checked as a private address.
      '/sitemap.xml': { status: 302, headers: { location: `http://localhost:${new URL(origin).port}/map.xml` }, body: '' },
      '/map.xml': { type: 'application/xml', body: urlset(`${origin}/a/`) },
    }));
    servers.push(server);

    const result = await scanSite(`${server.origin}/`, { allowPrivateNetworks: true });
    expect(result.sitemapFound).toBe(false);
    expect(result.warnings).toEqual([expect.stringMatching(/sitemap\.xml is not reachable/)]);
    expect(server.requests).not.toContain('/map.xml');
  });
});
