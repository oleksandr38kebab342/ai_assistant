import * as cheerio from 'cheerio';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SourceConfig } from '../../config/knowledge.js';
import { fetchExternal, OutboundError, type FetchExternalOptions } from '../../http/outbound.js';
import { decodeHtml } from '../charset.js';
import { documentIdFromPath, toSitePath } from '../classifier.js';
import { parseHtml } from '../parser.js';
import type { RawEvent } from '../pipeline.js';
import { collectDocumentLinks, type LoaderContext } from './common.js';

type CrawlerSource = Extract<SourceConfig, { type: 'crawler' }> & { startUrl: string };

// Above this share of failed page fetches the crawl is treated as incomplete rather than as
// "these pages no longer exist".
const MAX_FAILED_RATIO = 0.2;

// A page that answered 5xx/429 or did not answer at all still exists; the run must not drop it. A 404
// or 410 does mean "gone", so those only count toward MAX_FAILED_RATIO (a broken menu link is not a
// reason to stop indexing).
function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

const NON_HTML_EXTENSION = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf|zip|rar|7z|gz|jpe?g|png|gif|webp|svg|ico|mp[34]|avi|mov|webm|css|js|json|xml)$/i;

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** "blog.site.com" matches that host; "*.site.com" matches site.com and its subdomains (as in documents.allowedHosts). */
function hostAllowed(host: string, patterns: string[]): boolean {
  return patterns.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    return pattern.startsWith('*.') ? host === pattern.slice(2) || host.endsWith(pattern.slice(1)) : host === pattern;
  });
}

/** Child sitemaps read from one sitemap index; the rest of a longer index is not read. */
const MAX_CHILD_SITEMAPS = 50;
/** Sitemap files read in one discovery, children of every index included; and how many at a time. */
const MAX_SITEMAP_FILES = 200;
const SITEMAP_CONCURRENCY = 6;
/** The sitemap protocol allows 50 MB uncompressed per file. */
const SITEMAP_MAX_BYTES = 50 * 1024 * 1024;

/** `<loc>` values: CDATA-wrapped ones are literal text, the rest are XML-escaped. */
const LOC = /<loc>\s*(<!\[CDATA\[[\s\S]*?\]\]>|[^<]+?)\s*<\/loc>/g;

function locValue(raw: string): string {
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return cdata ? cdata[1]!.trim() : decodeXml(raw.trim());
}

async function readSitemap(
  url: string,
  fetchText: (url: string) => Promise<string | null>,
  /** Receives a reason for every part of the index that was not read. */
  limits: string[],
  /** Files this discovery may still read; shared by the whole tree. */
  budget: { left: number },
  depth = 0,
): Promise<{ loc: string; lastmod?: string }[]> {
  if (budget.left <= 0) {
    limits.push(`sitemap ${url} is not read: the limit of ${MAX_SITEMAP_FILES} sitemap files is reached`);
    return [];
  }
  budget.left--;
  const xml = await fetchText(url);
  if (!xml) return [];
  if (/<sitemapindex[\s>]/.test(xml)) {
    if (depth >= 2) {
      limits.push(`nested sitemap index ${url} is not followed`);
      return [];
    }
    const found = [...xml.matchAll(LOC)].map((m) => locValue(m[1]!));
    if (found.length > MAX_CHILD_SITEMAPS) {
      limits.push(`${url} lists ${found.length} sitemaps, only the first ${MAX_CHILD_SITEMAPS} are read`);
    }
    // A child on another host is not this site's sitemap: an index must not send the crawler anywhere
    // else (another server, or an internal address next to a private start host).
    const host = new URL(url).hostname;
    const children = found.slice(0, MAX_CHILD_SITEMAPS).filter((child) => {
      let childHost: string | undefined;
      try {
        childHost = new URL(child, url).hostname;
      } catch {
        childHost = undefined;
      }
      if (childHost === host) return true;
      limits.push(`sitemap ${child} listed in ${url} is on another host and is not read`);
      return false;
    });
    const nested: { loc: string; lastmod?: string }[][] = [];
    for (let i = 0; i < children.length; i += SITEMAP_CONCURRENCY) {
      const batch = children.slice(i, i + SITEMAP_CONCURRENCY);
      nested.push(...(await Promise.all(batch.map((child) => readSitemap(new URL(child, url).href, fetchText, limits, budget, depth + 1)))));
    }
    return nested.flat();
  }
  return [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].flatMap((m) => {
    const loc = [...m[1]!.matchAll(LOC)][0]?.[1];
    const lastmod = /<lastmod>\s*([^<]+?)\s*<\/lastmod>/.exec(m[1]!)?.[1];
    return loc ? [{ loc: locValue(loc), lastmod }] : [];
  });
}

interface SitemapDiscovery {
  /** The sitemap or index that yielded entries; undefined when none had any. */
  url?: string;
  entries: { loc: string; lastmod?: string }[];
  /** Every URL that was tried, in order, for the warning when nothing was found. */
  tried: string[];
}

/** `Sitemap:` lines of robots.txt that point into the same site. Other hosts are not fetched. */
function robotsSitemaps(robots: string, root: URL): string[] {
  const urls: string[] = [];
  for (const match of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) {
    try {
      const url = new URL(match[1]!, root);
      if (url.origin === root.origin) urls.push(url.href);
    } catch {
      // a malformed line is not a sitemap
    }
  }
  return urls;
}

/**
 * Finds the sitemap of a site, for the crawler and for the setup scan. Tried in order, stopping at
 * the first one with entries: /sitemap.xml, the Sitemap: lines of robots.txt, /sitemap_index.xml,
 * /wp-sitemap.xml. WordPress 5.5+ serves only the last one, so a site that has no /sitemap.xml
 * would otherwise look like it has no sitemap.
 */
export async function discoverSitemap(
  origin: string | URL,
  fetchText: (url: string) => Promise<string | null>,
  limits: string[],
): Promise<SitemapDiscovery> {
  const root = new URL('/', origin);
  const tried: string[] = [];
  const budget = { left: MAX_SITEMAP_FILES };
  const readAt = (url: string) => {
    tried.push(url);
    return readSitemap(url, fetchText, limits, budget);
  };

  const primary = new URL('/sitemap.xml', root).href;
  const primaryEntries = await readAt(primary);
  if (primaryEntries.length) return { url: primary, entries: primaryEntries, tried };

  const robotsUrl = new URL('/robots.txt', root).href;
  tried.push(robotsUrl);
  const robots = (await fetchText(robotsUrl)) ?? '';
  const candidates = new Set([
    ...robotsSitemaps(robots, root),
    new URL('/sitemap_index.xml', root).href,
    new URL('/wp-sitemap.xml', root).href,
  ]);
  for (const url of candidates) {
    if (tried.includes(url)) continue;
    const entries = await readAt(url);
    if (entries.length) return { url, entries, tried };
  }
  return { entries: [], tried };
}

/**
 * The text fetcher discoverSitemap takes, with what it needs to report about the requests: `answered`
 * is true once any request got a 2xx, `failed` once any request errored (refused address, timeout,
 * network, too large). A non-2xx answer is neither: the URL simply is not there.
 */
export function sitemapFetcher(options: FetchExternalOptions): {
  fetchText: (url: string) => Promise<string | null>;
  answered: () => boolean;
  failed: () => boolean;
} {
  let answered = false;
  let failed = false;
  const fetchText = async (url: string): Promise<string | null> => {
    try {
      const res = await fetchExternal(url, { maxBytes: SITEMAP_MAX_BYTES, ...options });
      if (!res.ok) return null;
      answered = true;
      return decodeHtml(res.body, res.headers.get('content-type'));
    } catch {
      failed = true;
      return null;
    }
  };
  return { fetchText, answered: () => answered, failed: () => failed };
}

/** The value of every `a[href]` of a page, in document order, as written in the HTML (relative values included). */
export function pageLinks(html: string): string[] {
  return cheerio
    .load(html)('a[href]')
    .map((_, a) => a.attribs.href ?? '')
    .get();
}

/** Crawls a live site (sitemap + same-origin links). Yields what it read; the pipeline makes the documents. */
async function* crawlSiteItems(source: CrawlerSource, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const start = new URL(source.startUrl);
  const outbound: FetchExternalOptions = {
    // Only the start origin the administrator wrote; allowedHosts and everything else stay block-listed.
    privateOrigin: source.allowPrivateNetworks ? start.origin : undefined,
    timeoutMs: source.timeoutMs,
    userAgent: source.userAgent,
    headers: { accept: 'text/html,application/xhtml+xml' },
  };
  // The PDFs linked from a private start host may come from that same host (see LinkedDocuments).
  if (source.allowPrivateNetworks && ctx.documents) ctx.documents.trustPrivateHost(start.host);

  const request = (url: string) => fetchExternal(url, { ...outbound, accept: /html/ });

  const queue: URL[] = [];
  const seen = new Set<string>();
  const lastModified = new Map<string, string>();
  // The start site, or a host the source names in allowedHosts (a department's blog next to its main site).
  const inScope = (url: URL) =>
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.origin === start.origin || hostAllowed(url.host, source.allowedHosts));

  const enqueue = (href: string, base: string | URL) => {
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      return;
    }
    if (!inScope(url) || url.search || NON_HTML_EXTENSION.test(url.pathname)) return;
    url.hash = '';
    if (seen.has(url.href)) return;
    seen.add(url.href);
    queue.push(url);
  };

  // The sitemap is the start host's only. Pages of an allowed host are reached through links; to read
  // that host's sitemap too, list one of its pages in startUrls (each start URL is crawled on its own).
  if (source.useSitemap) {
    const sitemapLimits: string[] = [];
    const sitemap = await discoverSitemap(start, sitemapFetcher(outbound).fetchText, sitemapLimits);
    // A capped index is a partial enumeration: report it, or the missing pages look deleted.
    for (const limit of sitemapLimits) {
      yield { kind: 'warning', message: `crawler: ${limit}` };
      yield { kind: 'incomplete', reason: `crawler ${start.origin}: ${limit}` };
    }
    if (!sitemap.entries.length) {
      yield { kind: 'warning', message: `crawler: no sitemap entries at ${sitemap.tried.join(', ')}` };
      // The sitemap is what enumerates the site; without it this run cannot claim full coverage.
      yield { kind: 'incomplete', reason: `crawler ${start.origin}: sitemap has no entries` };
    }
    for (const entry of sitemap.entries) {
      enqueue(entry.loc, start);
      if (entry.lastmod) lastModified.set(toSitePath(entry.loc), new Date(entry.lastmod).toISOString());
    }
  }
  enqueue(start.href, start);

  let fetched = 0;
  let failed = 0;
  const unavailable: string[] = [];
  // HTML pages that were read, and those that were empty because the browser renders them.
  let htmlPages = 0;
  let shellPages = 0;
  while (queue.length && fetched < source.maxPages) {
    const url = queue.shift()!;
    fetched++;
    // Set inside the try, yielded after it: a yield never sits in a block that catches this page's errors.
    let event: RawEvent | undefined;
    try {
      const res = await request(url.href);
      if (!res.ok) {
        failed++;
        if (isTransientStatus(res.status)) unavailable.push(`${url.href} (HTTP ${res.status})`);
        event = { kind: 'skip', origin: url.href, reason: `HTTP ${res.status}` };
      } else {
        const html = decodeHtml(res.body, res.headers.get('content-type'));
        const finalUrl = new URL(res.url);
        for (const href of pageLinks(html)) enqueue(href, finalUrl);

        const parsed = parseHtml(html, ctx.config.html);
        const path = toSitePath(finalUrl.href);
        // A page of another host (allowedHosts) is named by its absolute URL, as absoluteUrls does.
        // Decided by the requested URL, not the redirect target: a start page that redirects site.com -> www.site.com
        // must keep its id from run to run.
        const foreign = url.host !== start.host;
        htmlPages++;
        if (parsed.appShell && parsed.content.length < ctx.config.minContentChars && !ctx.classifier.isExcluded(path)) {
          shellPages++;
        }
        if (source.followLinks) collectDocumentLinks(parsed, finalUrl.href, path, ctx);
        // A page from another site needs its host in the id: two department sites can both have a
        // "/specialties-educational-programs/" page, and the second would be dropped as a duplicate.
        event = {
          kind: 'item',
          origin: finalUrl.href,
          body: { kind: 'html', page: parsed },
          path,
          url: source.absoluteUrls || foreign ? finalUrl.href : path,
          documentId: source.absoluteUrls || foreign ? documentIdFromPath(`/${finalUrl.host}${path}`) : undefined,
          sourceType: source.sourceType,
          updatedAt: foreign ? undefined : lastModified.get(path),
        };
      }
    } catch (e) {
      // Not an error of the site: a page that is a PDF or an image is not a page to index.
      if (e instanceof OutboundError && e.code === 'unexpected_type') {
        event = { kind: 'skip', origin: url.href, reason: 'not an HTML page' };
      } else {
        failed++;
        unavailable.push(`${url.href} (${(e as Error).message})`);
        // Kept as a skip, not a failed event: the page's failure is already in the crawl-level incomplete below.
        event = { kind: 'skip', origin: url.href, reason: `fetch error: ${(e as Error).message}` };
      }
    } finally {
      if (source.delayMs) await sleep(source.delayMs);
    }
    if (event) yield event;
  }
  // A capped crawl is a partial enumeration, the same as a capped sitemap: the pages behind the cap
  // are unknown, not deleted, so the run must not prune them.
  if (queue.length) {
    const message = `stopped at maxPages=${source.maxPages}, ${queue.length} URLs not visited`;
    yield { kind: 'warning', message: `crawler: ${message}` };
    yield { kind: 'incomplete', reason: `crawler ${start.origin}: ${message}` };
  }
  // A site that is down or rate-limiting answers with errors; its pages are not gone.
  if (fetched && failed / fetched > MAX_FAILED_RATIO) {
    yield { kind: 'incomplete', reason: `crawler ${start.origin}: ${failed} of ${fetched} pages failed to load` };
  } else if (unavailable.length) {
    const listed = unavailable.slice(0, 5).join(', ') + (unavailable.length > 5 ? `, +${unavailable.length - 5} more` : '');
    yield {
      kind: 'incomplete',
      reason: `crawler ${start.origin}: ${unavailable.length} page(s) temporarily unavailable: ${listed}`,
    };
  }
  // A few empty shells can be a stray page; most pages being shells means the site is client-rendered
  // and the crawl found almost nothing, which the operator must hear about before indexing.
  if (shellPages >= 1 && shellPages * 2 >= htmlPages) {
    yield {
      kind: 'warning',
      message:
        `crawler: ${shellPages} of ${htmlPages} pages are JavaScript app shells with no server-rendered text ` +
        '(their text is rendered in the browser and is missing from the index)',
    };
  }
}

/** Each start URL is crawled on its own, so maxPages applies to every one of them. */
export async function* crawlerItems(source: Extract<SourceConfig, { type: 'crawler' }>, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const starts = [...(source.startUrl ? [source.startUrl] : []), ...source.startUrls];
  if (!starts.length) {
    yield { kind: 'warning', message: 'crawler: no startUrl or startUrls configured' };
    return;
  }
  for (const startUrl of starts) yield* crawlSiteItems({ ...source, startUrl }, ctx);
}
