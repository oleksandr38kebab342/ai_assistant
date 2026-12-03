import { DEFAULT_USER_AGENT } from '../http/outbound.js';
import { fetchExternal } from '../http/outbound.js';
import { decodeHtml } from '../knowledge/charset.js';
import { discoverSitemap, pageLinks, sitemapFetcher } from '../knowledge/loaders/crawler.js';
import { parseHtml, type ParsedHtml } from '../knowledge/parser.js';
import { htmlFor } from './pack.js';
import { detectPlatform, type Platform } from './platforms.js';

export interface ScanOptions {
  maxPages?: number;
  timeoutMs?: number;
  userAgent?: string;
  /**
   * Lets the start page and its sitemap be read from a loopback or private address. Only for an address
   * the administrator names (the CLI's --allow-private); the setup wizard never sets it.
   */
  allowPrivateNetworks?: boolean;
}

export interface ScanResult {
  startUrl: string;
  title: string;
  /** Primary language subtag of the start page's `<html lang>`, lowercase. Undefined when the page names none. */
  language?: string;
  links: string[];
  sitemapFound: boolean;
  warnings: string[];
  /** The CMS or framework the start page shows; 'unknown' when no marker matches. */
  platform: Platform;
  /** Set when the start page is a client-side app shell (see ParsedHtml.appShell). */
  appShell?: ParsedHtml['appShell'];
}

/** The parser's app-shell threshold: recovered text this long is the page's text, not a stub. */
const APP_SHELL_RECOVERED_CHARS = 80;

/** Warning for an app shell whose text was not in the HTML; the operator has to fix the site or add content. */
function appShellWarning(kind: NonNullable<ParsedHtml['appShell']>, recovered: boolean): string {
  if (recovered) {
    return `The start page is a JavaScript app shell (${kind}): its text was recovered from embedded page data and may be incomplete.`;
  }
  return (
    `The start page is a JavaScript app shell (${kind}): its text is rendered in the browser, so the crawler will find almost nothing. ` +
    'Serve pre-rendered HTML (SSR/SSG), or add the content as files or manual records.'
  );
}

const SKIP = /\.(png|jpe?g|webp|svg|gif|pdf|zip|css|js|ico|woff2?|mp4|mp3|xml)$/i;

function normalize(href: string, base: string, host: string): string | undefined {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.host !== host) return undefined;
  if (SKIP.test(url.pathname)) return undefined;
  url.hash = '';
  return url.href;
}

/**
 * A cheap "what is on this site" pass for the setup wizard: the start page, its same-host links and
 * sitemap entries. It does not fetch every page; indexing does that later.
 */
export async function scanSite(startUrl: string, options: ScanOptions = {}): Promise<ScanResult> {
  const maxPages = options.maxPages ?? 200;
  const base = new URL(startUrl);
  const host = base.host;
  const links = new Set<string>([base.href]);
  const outbound = {
    privateOrigin: options.allowPrivateNetworks ? base.origin : undefined,
    timeoutMs: options.timeoutMs ?? 15_000,
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
  };

  const response = await fetchExternal(startUrl, outbound);
  if (!response.ok) throw new Error(`Site returned HTTP ${response.status}`);
  const html = decodeHtml(response.body, response.headers.get('content-type'));
  // The platform decides the selectors, so it is detected first; the same html settings the pack gets.
  const platform = detectPlatform(html, response.headers, base.host);
  const parsed = parseHtml(html, htmlFor(platform));
  const warnings: string[] = [];
  if (parsed.appShell) {
    // The parser takes the text from the embedded page data only when the rendered text is shorter
    // than its threshold, so a content this long means it was recovered from that data (same threshold as the parser).
    warnings.push(appShellWarning(parsed.appShell, parsed.content.length >= APP_SHELL_RECOVERED_CHARS));
  }

  // The same discovery as the crawler, so the sitemap fact the wizard records matches what the
  // crawl will actually read (a WordPress site has only /wp-sitemap.xml, for example).
  const sitemapReader = sitemapFetcher(outbound);
  const sitemapLimits: string[] = [];
  const sitemap = await discoverSitemap(base.origin, sitemapReader.fetchText, sitemapLimits);
  warnings.push(...sitemapLimits);
  for (const entry of sitemap.entries) {
    const url = normalize(entry.loc, base.origin, host);
    if (url) links.add(url);
  }
  // Then every link of the start page, menus included, as the crawler reads them (pageLinks). The
  // sitemap comes first: it lists the pages themselves, and the list is cut at maxPages.
  // Relative links resolve against the page that was actually read, after any redirect.
  for (const href of pageLinks(html)) {
    const url = normalize(href, response.url, host);
    if (url) links.add(url);
  }
  // 200 is not enough: a soft 404 or an SPA fallback answers 200 with HTML. The crawler needs
  // entries, so reporting "found" without any would make it declare the source incomplete and
  // the wizard refuse the site.
  const sitemapFound = sitemap.entries.length > 0;
  if (!sitemapFound && sitemapReader.failed()) {
    warnings.push('sitemap.xml is not reachable; only links from the start page were found');
  } else if (!sitemapFound && sitemapReader.answered()) {
    warnings.push('sitemap.xml has no <loc> entries; only links from the start page were found');
  }

  return {
    startUrl,
    title: parsed.title,
    language: parsed.language,
    links: [...links].slice(0, maxPages),
    sitemapFound,
    warnings,
    platform,
    appShell: parsed.appShell,
  };
}
