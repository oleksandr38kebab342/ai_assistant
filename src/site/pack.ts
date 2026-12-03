import { readFileSync, writeFileSync } from 'node:fs';
import { knowledgeConfigSchema, type HtmlConfig, type KnowledgeConfig } from '../config/knowledge.js';
import type { SourceType } from '../knowledge/types.js';
import { loadSiteConfig, parseSiteConfig, type SiteConfig } from './config.js';
import { PLATFORM_PROFILES, type Platform } from './platforms.js';

/**
 * The one shape of a site pack: both configs plus the envelope. Every producer (the wizard's download
 * and apply, `site:init`, `site:export`) and every reader (`site:import`, the tests) uses this type.
 */
export interface SitePack {
  schemaVersion: 1;
  exportedAt: string;
  site: SiteConfig;
  knowledge: KnowledgeConfig;
}

/** The defaults of a new pack, used by both the wizard and the CLI so they cannot drift apart. */
export const PACK_DEFAULTS = {
  locale: 'uk',
  maxPages: 500,
  /** Pause between crawler requests, in ms. */
  delayMs: 300,
  tone: 'polite',
  color: '#1f5fae',
  position: 'right',
} as const;

/**
 * Generic page chrome, for sites with no known platform. Everything here is a navigation, banner or
 * widget, never the article itself; a platform profile adds its own selectors on top (platforms.ts).
 */
export const DEFAULT_HTML: HtmlConfig = {
  contentSelectors: ['main', 'article', '[role=main]', 'body'],
  titleSelectors: ['main h1', 'article h1', '[role=main] h1', "meta[property='og:title']", 'title', 'h1'],
  titleStripPatterns: [],
  removeSelectors: [
    // Site header and footer only as direct children of body: a class "header" can also name a
    // block inside the article itself.
    'body > header',
    'body > footer',
    '.site-header',
    '.site-footer',
    '#header',
    '#footer',
    'nav',
    'aside',
    '[role=navigation]',
    '[role=banner]',
    '[role=contentinfo]',
    '[role=search]',
    '[aria-hidden=true]',
    '[hidden]',
    'script',
    'style',
    'noscript',
    'template',
    'svg',
    'iframe',
    // Not "form": ASP.NET WebForms (older Umbraco) wraps the whole page in one <form>.
    'form[role=search]',
    '.search-form',
    // Not "button": accordion FAQs keep their questions in buttons.
    // Named banners, not [class*=cookie]: a wrapper such as "page has-cookie-bar" holds the page.
    '#cookie-notice',
    '.cookie-notice',
    '.cookie-banner',
    '#cookie-banner',
    '.cookie-consent',
    '#cookie-law-info-bar',
    '#CybotCookiebotDialog',
    '#onetrust-consent-sdk',
    '.cc-window',
    '.cmplz-cookiebanner',
    '.gdpr',
    '.breadcrumb',
    '.breadcrumbs',
    '[aria-label*=breadcrumb i]',
    'nav.woocommerce-breadcrumb',
    '.sidebar',
    '#sidebar',
    '.widget-area',
    '.skip-link',
    '.screen-reader-text',
    '.sr-only',
    '.share',
    '.social',
    '.print',
    '.navbar',
    // Not ".menu": a restaurant's menu is content. Menus are lists inside nav or with this class.
    'ul.menu',
    '#menu',
  ],
  cardSelectors: [],
};

/**
 * Page types from the URL alone, for sites that give no metadata. Patterns are lower-case because
 * the paths are; the first match wins, so a platform's own rules come before these.
 */
export const DEFAULT_SOURCE_TYPES: { pattern: string; type: SourceType }[] = [
  { pattern: '(^|/)(news|novyny|novyni|novosti|blog|press|events|podii|afisha|anons)(/|$)', type: 'news' },
  { pattern: '(^|/)(contacts?|kontakty|kontakt)(/|$)', type: 'contact' },
  { pattern: '(^|/)(faq|pytannia|chasti-pytannia)(/|$)', type: 'faq' },
  { pattern: '(^|/)(prices?|tsiny|ceny|vartist)(/|$)', type: 'price' },
  { pattern: '(^|/)(documents|dokumenty|normatyvni)(/|$)', type: 'rules' },
];

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** The html settings of a site on this platform: its selectors first, then the generic ones, without repeats. */
export function htmlFor(platform: Platform): HtmlConfig {
  const profile = PLATFORM_PROFILES[platform];
  return {
    contentSelectors: unique([...(profile.contentSelectors ?? []), ...DEFAULT_HTML.contentSelectors]),
    titleSelectors: unique([...(profile.titleSelectors ?? []), ...DEFAULT_HTML.titleSelectors]),
    titleStripPatterns: [],
    removeSelectors: unique([...DEFAULT_HTML.removeSelectors, ...(profile.removeSelectors ?? [])]),
    cardSelectors: [],
  };
}

interface SitePackOptions {
  /** Start URL. Whether the address is allowed is the caller's decision (the wizard refuses private hosts). */
  url: string;
  /** Shown name. Defaults to the host, with its port if it has one. */
  name?: string;
  /** Site id. Defaults to deriveSiteId(hostname). */
  id?: string;
  locale?: string;
  maxPages?: number;
  /** Whether the site serves a sitemap; the caller decides (a scan, or the wizard's assumption). */
  useSitemap: boolean;
  /** The platform from a scan; without it the generic rules apply. */
  platform?: Platform;
  /**
   * The administrator's choice for a site on localhost or a private network (site:init --allow-private).
   * Only then the crawler source carries allowPrivateNetworks; the wizard never passes it.
   */
  allowPrivateNetworks?: boolean;
}

/**
 * Derives a site id from a hostname: lowercase slug, starting with a letter or digit, at most 63
 * characters (the schema's limit). The port is not part of the id.
 */
export function deriveSiteId(hostname: string): string {
  const slug = hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = /^[a-z0-9]/.test(slug) ? slug : `site-${slug}`;
  const id = base.slice(0, 63).replace(/-+$/g, '');
  return id.length >= 2 ? id : 'site';
}

/** Builds a validated pack from a start URL. Throws when the result breaks the site or knowledge schema. */
export function buildSitePack(options: SitePackOptions): SitePack {
  const target = new URL(options.url);
  const host = target.host;
  const name = options.name ?? host;
  const site = parseSiteConfig({
    schemaVersion: 1,
    id: options.id ?? deriveSiteId(target.hostname),
    name,
    locale: options.locale ?? PACK_DEFAULTS.locale,
    domains: [host],
    branding: { title: name, color: PACK_DEFAULTS.color, position: PACK_DEFAULTS.position },
    chat: { tone: PACK_DEFAULTS.tone },
  });
  const platform = options.platform ?? 'unknown';
  const profile = PLATFORM_PROFILES[platform];
  const knowledge = knowledgeConfigSchema.parse({
    defaultLanguage: site.locale.split('-')[0] ?? PACK_DEFAULTS.locale,
    html: htmlFor(platform),
    sources: [
      {
        type: 'crawler',
        enabled: true,
        startUrl: target.href,
        useSitemap: options.useSitemap,
        maxPages: options.maxPages ?? PACK_DEFAULTS.maxPages,
        delayMs: PACK_DEFAULTS.delayMs,
        followLinks: true,
        ...(options.allowPrivateNetworks ? { allowPrivateNetworks: true } : {}),
      },
    ],
    documents: { allowedHosts: [host] },
    // The platform's rules come first: the classifier takes the first match.
    exclude: profile.exclude ?? [],
    sourceTypes: [...(profile.sourceTypes ?? []), ...DEFAULT_SOURCE_TYPES],
  });
  return toPack(site, knowledge);
}

function toPack(site: SiteConfig, knowledge: KnowledgeConfig): SitePack {
  return { schemaVersion: 1, exportedAt: new Date().toISOString(), site, knowledge };
}

/** Reads the two configs of an installation into one portable pack. */
export function createSitePack(sitePath: string, knowledgePath: string): SitePack {
  return toPack(loadSiteConfig(sitePath), parseKnowledge(JSON.parse(readFileSync(knowledgePath, 'utf8'))));
}

export function writeSitePack(file: string, pack: SitePack): void {
  writeFileSync(file, JSON.stringify(pack, null, 2), 'utf8');
}

function parseKnowledge(raw: unknown): KnowledgeConfig {
  const parsed = knowledgeConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'knowledge'}: ${i.message}`).join('; ');
    throw new Error(`Invalid knowledge config in site pack: ${issues}`);
  }
  return parsed.data;
}

/** Validates a pack before anything is written to disk. */
export function parseSitePack(raw: unknown): SitePack {
  const value = raw as Partial<SitePack> | null;
  if (!value || typeof value !== 'object') throw new Error('Site pack must be a JSON object');
  if (value.schemaVersion !== 1) throw new Error(`Unsupported site pack schemaVersion: ${String(value.schemaVersion)}`);
  return {
    schemaVersion: 1,
    exportedAt: String(value.exportedAt ?? new Date().toISOString()),
    site: parseSiteConfig(value.site),
    knowledge: parseKnowledge(value.knowledge),
  };
}

export function readSitePack(file: string): SitePack {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Cannot read site pack "${file}": ${(e as Error).message}`);
  }
  return parseSitePack(raw);
}
