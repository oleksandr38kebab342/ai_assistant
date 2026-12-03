import type { SourceType } from '../knowledge/types.js';

/**
 * The CMS or framework a site is built with. Each one renders its pages differently, so the same
 * generic rules miss its navigation, sidebars and cookie banners; a known platform gets a profile.
 */
export type Platform = 'wordpress' | 'umbraco' | 'drupal' | 'joomla' | 'tilda' | 'wix' | 'next' | 'nuxt' | 'static' | 'unknown';

interface PlatformProfile {
  platform: Platform;
  label: string;
  /** Tried before the generic content selectors, in this order. */
  contentSelectors?: string[];
  /** Added to the generic chrome removal. */
  removeSelectors?: string[];
  titleSelectors?: string[];
  /** Regexes for paths that are not content (login, feeds, tag archives). Matched against the site path. */
  exclude?: string[];
  /** Regexes that set a page type for the paths of this platform; they come before the generic ones. */
  sourceTypes?: { pattern: string; type: SourceType }[];
}

/** Lower-cased header names mapped to their values, whatever the caller's header type was. */
type HeaderMap = Map<string, string>;

function headerMap(headers: Headers | Record<string, string> | undefined): HeaderMap {
  if (!headers) return new Map();
  if (headers instanceof Headers) return new Map([...headers.entries()]);
  return new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

/** Content of every <meta name="generator">, lower-cased. Attribute order and quoting vary between CMSs. */
function generators(html: string): string[] {
  return [...html.matchAll(/<meta\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((tag) => /\bname\s*=\s*["']?generator\b/i.test(tag))
    .map((tag) => (/\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? '').toLowerCase());
}

function hasGenerator(generated: string[], name: RegExp): boolean {
  return generated.some((value) => name.test(value));
}

function isAspNet(html: string, headers: HeaderMap): boolean {
  return (
    /__VIEWSTATE/.test(html) ||
    headers.has('x-aspnet-version') ||
    /asp\.net/i.test(headers.get('x-powered-by') ?? '')
  );
}

/**
 * Whether the page itself serves a path like /wp-content/: a link to someone else's WordPress blog
 * or an image hot-linked from it must not make this site a WordPress site. Only attribute values
 * count, and an absolute URL counts only on the page's own host (any host when it is not known).
 */
function hasOwnPath(html: string, path: RegExp, host?: string): boolean {
  for (const match of html.matchAll(/\b(?:src|href|content|action|data-src)\s*=\s*["']([^"']+)["']/gi)) {
    const value = match[1]!;
    if (!path.test(value)) continue;
    if (!/^(?:https?:)?\/\//i.test(value) || !host) return true;
    try {
      if (new URL(value, 'http://relative.invalid').host === host) return true;
    } catch {
      // not a URL
    }
  }
  return false;
}

/** Umbraco serves media with ?rnd= or ?anchor= / width= query strings; ASP.NET adds its own markers. */
function isUmbraco(html: string, headers: HeaderMap, generated: string[], host?: string): boolean {
  if (hasOwnPath(html, /\/umbraco\//i, host) || hasGenerator(generated, /umbraco/)) return true;
  if ([...headers.keys()].some((name) => name.startsWith('x-umbraco-'))) return true;
  return /\/media\/[^"'\s<>]*\?[^"'\s<>]*\b(rnd|anchor|width)=/i.test(html) && isAspNet(html, headers);
}

/**
 * The first platform whose markers are present. The order is part of the contract: a WordPress site
 * often loads React widgets, and that must not make it a Next.js site.
 */
export function detectPlatform(html: string, headers?: Headers | Record<string, string>, host?: string): Platform {
  const map = headerMap(headers);
  const generated = generators(html);

  if (
    hasOwnPath(html, /\/wp-(content|includes|json)\//, host) ||
    hasGenerator(generated, /wordpress/)
  ) {
    return 'wordpress';
  }
  if (isUmbraco(html, map, generated, host)) return 'umbraco';
  if (
    hasGenerator(generated, /drupal/) ||
    /drupal/i.test(map.get('x-generator') ?? '') ||
    hasOwnPath(html, /\/sites\/default\/files\//, host) ||
    /data-drupal-/.test(html) ||
    /drupal-settings-json/.test(html)
  ) {
    return 'drupal';
  }
  if (
    hasGenerator(generated, /joomla/) ||
    hasOwnPath(html, /\/media\/jui\//, host) ||
    hasOwnPath(html, /\/components\/com_/, host) ||
    hasOwnPath(html, /option=com_/, host)
  ) {
    return 'joomla';
  }
  if (/tildacdn/.test(html) || /t-records/.test(html) || /data-tilda-/.test(html)) return 'tilda';
  if (
    /static\.wixstatic\.com/.test(html) ||
    /parastorage\.com/.test(html) ||
    hasGenerator(generated, /wix/) ||
    map.has('x-wix-request-id')
  ) {
    return 'wix';
  }
  if (/__NEXT_DATA__/.test(html) || /\/_next\/static\//.test(html) || /id=["']__next["']/.test(html)) return 'next';
  if (/__NUXT__/.test(html) || /__NUXT_DATA__/.test(html) || /\/_nuxt\//.test(html) || /id=["']__nuxt["']/.test(html)) {
    return 'nuxt';
  }
  if (hasGenerator(generated, /hugo|jekyll|gatsby|eleventy|hexo|astro|mkdocs|docusaurus/)) return 'static';
  return 'unknown';
}

/**
 * Selectors per platform. They are the markers of each CMS's own layout, so they are tried first
 * and the generic rules (pack.ts DEFAULT_HTML) stay as the fallback.
 */
export const PLATFORM_PROFILES: Record<Platform, PlatformProfile> = {
  wordpress: {
    platform: 'wordpress',
    label: 'WordPress',
    contentSelectors: ['.entry-content', 'article', '#primary', 'main'],
    removeSelectors: [
      '.sharedaddy',
      '.jp-relatedposts',
      '#comments',
      '.comments-area',
      '.post-navigation',
      '.nav-links',
      '.widget-area',
      '#secondary',
    ],
    // Login, REST API, feeds, tag and author archives and paginated listings are not content.
    exclude: ['^/wp-(admin|login|json)', '/feed/?$', '^/(tag|author)/', '/page/\\d+/?$'],
    // Dated posts are news; the URL is the only sign the theme gives.
    sourceTypes: [{ pattern: '^/\\d{4}/\\d{2}/', type: 'news' }],
  },
  umbraco: {
    platform: 'umbraco',
    label: 'Umbraco',
    contentSelectors: ['#content', '.main-content', '[role=main]'],
    removeSelectors: ['.cookie-consent', '.print', '.breadcrumb', '.skip', '.top-nav'],
  },
  drupal: {
    platform: 'drupal',
    label: 'Drupal',
    contentSelectors: ['.region-content', '#block-system-main', '.node__content', 'main'],
    removeSelectors: [
      '.region-sidebar-first',
      '.region-sidebar-second',
      '.region-header',
      '.region-footer',
      '#toolbar-administration',
      // Local tasks (View / Edit) only; a bare .tabs is often a content tab set.
      'nav.tabs',
      '.tabs--primary',
      'ul.tabs.primary',
      'ul.tabs.secondary',
      '.contextual',
    ],
    exclude: ['^/(user|admin|node/add|search)(/|$)'],
  },
  joomla: {
    platform: 'joomla',
    label: 'Joomla',
    contentSelectors: ['.item-page', '#content', '.com-content-article', 'main'],
    removeSelectors: ['.mod-menu', '.breadcrumb', '#system-message-container'],
  },
  tilda: {
    platform: 'tilda',
    label: 'Tilda',
    contentSelectors: ['#allrecords'],
    // Global header and footer pages are rendered into #t-header and #t-footer.
    removeSelectors: ['#t-header', '#t-footer', '.t-menu', '.t228', '.t450', '.t-cover__arrow', '.t-popup'],
  },
  wix: {
    platform: 'wix',
    label: 'Wix',
    contentSelectors: ['#PAGES_CONTAINER', 'main', '#SITE_PAGES'],
    removeSelectors: ['#SITE_HEADER', '#SITE_FOOTER', '#WIX_ADS'],
  },
  next: { platform: 'next', label: 'Next.js' },
  nuxt: { platform: 'nuxt', label: 'Nuxt' },
  static: { platform: 'static', label: 'Static site generator' },
  unknown: { platform: 'unknown', label: 'Unknown' },
};
