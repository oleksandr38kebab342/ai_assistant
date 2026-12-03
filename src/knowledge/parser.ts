import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { HtmlConfig } from '../config/knowledge.js';
import { normalizeInline, normalizeText } from './cleaner.js';
import type { SourceType } from './types.js';

interface PageLink {
  href: string;
  text: string;
}

export interface ParsedHtml {
  title: string;
  content: string;
  /** Links found in the cleaned content (menus and footers are already removed). */
  links: PageLink[];
  language?: string;
  canonicalUrl?: string;
  description?: string;
  publishedAt?: string;
  modifiedAt?: string;
  /** Type suggested by page metadata (JSON-LD @type, itemtype, og:type); undefined when nothing strong. */
  pageType?: SourceType;
  /** Set when the page is a client-side app shell: almost no text, plus a mount point / framework marker. */
  appShell?: 'next' | 'nuxt' | 'react' | 'vue' | 'angular' | 'app';
}

type AppShellKind = NonNullable<ParsedHtml['appShell']>;
type PageMeta = Pick<ParsedHtml, 'language' | 'canonicalUrl' | 'description' | 'publishedAt' | 'modifiedAt' | 'pageType'>;
type ElementSet = cheerio.Cheerio<Element>;
/** Link-free text length of every element of a tree, computed once. */
type LinkFreeLengths = Map<Element, number>;

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; depth: number; text: string }
  | { kind: 'row'; text: string };

const HEADING_TAG = /^h([1-6])$/;
const IGNORED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head']);
// Inside these elements a heading tag is just styled text (list items, link cards, captions).
const HEADING_FREE_CONTAINERS = new Set(['li', 'a', 'dt', 'dd', 'caption', 'figcaption', 'label', 'summary']);
const MAX_HEADING_CHARS = 150;
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'dialog', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hgroup', 'hr', 'main',
  'nav', 'p', 'pre', 'section', 'summary',
  // Table parts are block boundaries when a layout table is walked like a container.
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
]);

// --- Layout vs data tables -------------------------------------------------------------------

// Block elements inside a cell mean the table lays out prose, not a grid of values.
const LAYOUT_BLOCK_TAGS = new Set(['div', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'form', 'table']);
const LAYOUT_CELL_MAX_CHARS = 300;
const ROW_TAGS = new Set(['tr']);
const ROW_OR_GROUP_TAGS = new Set(['tr', 'thead', 'tbody', 'tfoot']);
const CELL_TAGS = new Set(['th', 'td']);
const CAPTION_TAGS = new Set(['caption']);

// --- Content root (used only when no configured selector matched) -------------------------

const CONTENT_CANDIDATES = [
  '[role=main]', '#main-content', '#content', '#main', '.entry-content', '.post-content', '.page-content',
  '.article-content', '.content', '#primary', '.main-content', '.site-content', 'article',
];
// A candidate is the content only when it holds most of the text of the page without chrome.
const CANDIDATE_BODY_SHARE = 0.6;
// A chrome-looking element holding this share of the text is the page itself, so it is kept.
const CHROME_KEEP_SHARE = 0.6;
// If chrome stripping leaves less than this share of the text, the chrome rules misfired.
const CHROME_SAFETY_SHARE = 0.3;
// The descent goes on while one child holds this share of the parent's text.
const MAIN_CHILD_SHARE = 0.7;
// The descent stops at these: a dominant paragraph or list is a block of the content, and its
// siblings (say, a PDF link beside the text) would be lost by stepping into it. Chrome is never entered.
const DESCENT_STOP_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'pre', 'blockquote', 'figure', 'form',
  'nav', 'header', 'footer', 'aside',
]);
const CHROME_TAGS = new Set(['header', 'nav', 'footer', 'aside']);
const CHROME_ROLES = new Set(['banner', 'navigation', 'contentinfo', 'complementary', 'search']);
// Matched as whole words inside class and id tokens: "cookie-notice" and "main_menu" match,
// "shareholders" and "elementor-widget-text-editor" do not.
const CHROME_WORDS = [
  'cookie', 'consent', 'gdpr', 'breadcrumb', 'sidebar', 'menu', 'navbar', 'social', 'share', 'skip-link', 'print',
];
const CHROME_WHOLE_TOKENS = new Set(['widget-area', 'widgets']);

// --- Titles ---------------------------------------------------------------------------------

const LOGO_SELECTOR = [
  '[class*=logo i]', '[id*=logo i]', '[class*=brand i]', '[id*=brand i]',
  '[class*=site-title i]', '[id*=site-title i]', '[class*=site-name i]', '[id*=site-name i]',
].join(', ');
const CHROME_HEADING_SELECTOR = `header, nav, [role=banner], ${LOGO_SELECTOR}`;
// A logo inside the content is a partner or a product, not the site's name.
const CONTENT_CONTAINER_SELECTOR = 'main, article, [role=main]';
const SITE_NAME_MAX_CHARS = 80;
// Capturing group: split() keeps the separators, so a title can be rebuilt verbatim.
const TITLE_SEPARATOR = /( \| | - | – | — | :: | • | « | » | \/ )/;
// " - " and " / " are too common inside real titles to count as a site-name separator.
const STRONG_TITLE_SEPARATOR = / \| | – | — | :: | • | « | » /;
// WordPress home pages read "Site – Tagline": a leading site name followed by a dash stays.
const DASH_SEPARATORS = new Set([' – ', ' — ']);

// --- Embedded app data ---------------------------------------------------------------------

const SHELL_MIN_CONTENT_CHARS = 80;
const SHELL_KIND_SELECTORS: [AppShellKind, string][] = [
  ['next', '#__next, script#__NEXT_DATA__'],
  ['nuxt', '#__nuxt, script#__NUXT_DATA__'],
  ['angular', '[ng-app], [ng-version], app-root'],
  ['react', '#root'],
  ['vue', '#app'],
];
// Keys whose string values are identifiers, links or media, never article text.
const NON_PROSE_KEYS = new Set(['id', 'slug', 'href', 'url', 'src', 'image', '__typename', 'locale']);
const EMBEDDED_MAX_CHARS = 20000;

const SCHEMA_PAGE_TYPES = new Map<string, SourceType>([
  ['NewsArticle', 'news'],
  ['BlogPosting', 'news'],
  ['LiveBlogPosting', 'news'],
  ['ContactPage', 'contact'],
  ['FAQPage', 'faq'],
  ['Course', 'course'],
]);

class BlockBuilder {
  readonly blocks: Block[] = [];
  readonly links: PageLink[] = [];
  private buffer = '';
  private listLevel = 0;

  text(value: string): void {
    this.buffer += value;
  }

  lineBreak(): void {
    this.buffer += '\n';
  }

  flush(): void {
    const text = this.buffer
      .split('\n')
      .map(normalizeInline)
      .filter(Boolean)
      .join('\n');
    this.buffer = '';
    if (!text) return;
    if (this.listLevel > 0) this.blocks.push({ kind: 'list', depth: this.listLevel - 1, text });
    else this.blocks.push({ kind: 'paragraph', text });
  }

  paragraph(text: string): void {
    this.flush();
    if (text) this.blocks.push({ kind: 'paragraph', text });
  }

  heading(level: number, text: string): void {
    this.flush();
    if (text) this.blocks.push({ kind: 'heading', level, text });
  }

  row(text: string): void {
    this.flush();
    if (text) this.blocks.push({ kind: 'row', text });
  }

  enterList(): void {
    this.flush();
    this.listLevel++;
  }

  exitList(): void {
    this.flush();
    this.listLevel = Math.max(0, this.listLevel - 1);
  }
}

function isElement(node: AnyNode): node is Element {
  return node.type === 'tag' || node.type === 'script' || node.type === 'style';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function inlineText(node: AnyNode): string {
  if (node.type === 'text') return node.data;
  if (!isElement(node) || IGNORED_TAGS.has(node.name)) return '';
  if (node.name === 'br') return ' ';
  const text = node.children.map(inlineText).join('');
  // Paragraphs inside a cell are separate words: "<p>Галузь</p><p>знань</p>" is not "Галузьзнань".
  return BLOCK_TAGS.has(node.name) || node.name === 'li' ? ` ${text} ` : text;
}

/** Normalized text length of a node; scripts and styles are not text. */
function textLength(node: AnyNode): number {
  if (node.type === 'text') return normalizeInline(node.data).length;
  if (!isElement(node) || IGNORED_TAGS.has(node.name)) return 0;
  return node.children.reduce((sum, child) => sum + textLength(child), 0);
}

interface TextCounts {
  total: number;
  /** Part of the total that sits inside links. */
  linked: number;
}

/**
 * Link-free text length of every element under root, in one bottom-up pass. Text inside a link
 * counts as link text for the link and for everything above it.
 */
function measureLinkFree(root: Element): LinkFreeLengths {
  const lengths: LinkFreeLengths = new Map();
  measureNode(root, lengths);
  return lengths;
}

function measureNode(node: AnyNode, lengths: LinkFreeLengths): TextCounts {
  if (node.type === 'text') return { total: normalizeInline(node.data).length, linked: 0 };
  if (!isElement(node) || IGNORED_TAGS.has(node.name)) return { total: 0, linked: 0 };
  const counts: TextCounts = { total: 0, linked: 0 };
  for (const child of node.children) {
    const sub = measureNode(child, lengths);
    counts.total += sub.total;
    counts.linked += sub.linked;
  }
  if (node.name === 'a') counts.linked = counts.total;
  lengths.set(node, counts.total - counts.linked);
  TEXT_COUNTS.set(node, { total: counts.total, linked: counts.linked });
  return counts;
}

/** Total and linked text of every measured element, kept beside the link-free lengths. */
const TEXT_COUNTS = new WeakMap<Element, TextCounts>();

const LINK_BLOCK_TAGS = new Set(['table', 'tr', 'td', 'ul', 'ol', 'div', 'p', 'center']);
const LINK_BLOCK_SHARE = 0.8;
const DOCUMENT_LINK = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf)(?:[?#]|$)/i;
const LINK_BLOCK_MAX_PAGE_SHARE = 0.3;

/**
 * Old table-based sites and many themes give their menu no tag, role or class: it is a row of
 * links. A block whose text is almost all links and that is a small part of the page is navigation.
 * Measured against the page's whole text, links included, so a page that is a list of documents
 * keeps its list.
 */
function isLinkBlock(element: Element, pageTotal: number): boolean {
  if (!LINK_BLOCK_TAGS.has(element.name)) return false;
  const counts = TEXT_COUNTS.get(element);
  if (!counts || counts.total === 0) return false;
  if (counts.linked / counts.total < LINK_BLOCK_SHARE || counts.total >= pageTotal * LINK_BLOCK_MAX_PAGE_SHARE) return false;
  const links = descendantElements(element).filter((child) => child.name === 'a');
  // One link is a sentence ("download the form"), not a menu; a list of PDFs is the page's documents.
  return links.length >= 2 && !links.some((a) => DOCUMENT_LINK.test(a.attribs.href ?? ''));
}

function collectLinks(node: AnyNode, links: PageLink[]): void {
  if (!isElement(node) || IGNORED_TAGS.has(node.name)) return;
  if (node.name === 'a' && node.attribs.href) {
    links.push({ href: node.attribs.href, text: normalizeInline(inlineText(node)) });
  }
  for (const child of node.children) collectLinks(child, links);
}

/** All element descendants in document order. Plain traversal: cheerio's selector queries are too slow per table. */
function descendantElements(node: Element, out: Element[] = []): Element[] {
  for (const child of node.children) {
    if (!isElement(child)) continue;
    out.push(child);
    descendantElements(child, out);
  }
  return out;
}

function childElements(node: Element, names: Set<string>): Element[] {
  return node.children.filter(isElement).filter((child) => names.has(child.name));
}

const LAYOUT_MAX_ROWS = 3;

/**
 * A layout table lays out prose (menus, columns, cards): it has no grid meaning. A table with
 * header cells is always a data table, even when its cells hold paragraphs.
 */
function isLayoutTable(table: Element): boolean {
  const role = table.attribs['role']?.toLowerCase();
  if (role === 'presentation' || role === 'none') return true;
  const inside = descendantElements(table);
  if (inside.some((element) => element.name === 'table')) return true;
  if (inside.some((element) => element.name === 'th')) return false;
  // A page layout has a row or three (header, body, footer); a grid with more rows is data, even
  // when its cells hold paragraphs pasted from Word (the grants and programmes tables do).
  if (ownRows(table).length > LAYOUT_MAX_ROWS) return false;
  return inside.some((element) => element.name === 'td' && hasLayoutContent(element));
}

function hasLayoutContent(cell: Element): boolean {
  const inside = descendantElements(cell);
  return (
    inside.some((element) => LAYOUT_BLOCK_TAGS.has(element.name)) ||
    // A single paragraph is a value in a grid cell; two or more are prose.
    inside.filter((element) => element.name === 'p').length > 1 ||
    textLength(cell) > LAYOUT_CELL_MAX_CHARS
  );
}

/** Rows of this table only: rows of a nested table belong to that table. */
function ownRows(table: Element): Element[] {
  const rows: Element[] = [];
  for (const child of childElements(table, ROW_OR_GROUP_TAGS)) {
    if (child.name === 'tr') rows.push(child);
    else rows.push(...childElements(child, ROW_TAGS));
  }
  return rows;
}

/** A data table becomes a caption paragraph followed by one "a | b" row per table row. */
function renderDataTable(table: Element, b: BlockBuilder): void {
  for (const caption of childElements(table, CAPTION_TAGS)) {
    collectLinks(caption, b.links);
    b.paragraph(normalizeInline(inlineText(caption)));
  }
  for (const tr of ownRows(table)) {
    const texts = childElements(tr, CELL_TAGS)
      .map((cell) => {
        collectLinks(cell, b.links);
        return normalizeInline(inlineText(cell));
      })
      .filter(Boolean);
    if (texts.length > 0) b.row(texts.join(' | '));
  }
}

/** CMS editors often use heading tags to style ordinary sentences; those are paragraphs. */
function looksLikeHeading(text: string): boolean {
  return text.length <= MAX_HEADING_CHARS && !/[.!?…;]$/.test(text);
}

function walk($: cheerio.CheerioAPI, node: AnyNode, b: BlockBuilder, headingsAllowed = true): void {
  if (node.type === 'text') {
    b.text(node.data);
    return;
  }
  if (!isElement(node)) return;
  const tag = node.name.toLowerCase();
  if (IGNORED_TAGS.has(tag)) return;

  if (tag === 'br') {
    b.lineBreak();
    return;
  }
  // Layout tables fall through and are walked like any container.
  if (tag === 'table' && !isLayoutTable(node)) {
    renderDataTable(node, b);
    return;
  }
  if (tag === 'a' && node.attribs.href) {
    b.links.push({ href: node.attribs.href, text: normalizeInline(inlineText(node)) });
  }
  const heading = HEADING_TAG.exec(tag);
  if (heading && headingsAllowed) {
    const text = normalizeInline(inlineText(node));
    if (looksLikeHeading(text)) {
      b.heading(Number(heading[1]), text);
      return;
    }
  }
  if (tag === 'ul' || tag === 'ol') {
    b.enterList();
    for (const child of node.children) walk($, child, b, headingsAllowed);
    b.exitList();
    return;
  }

  const childHeadingsAllowed = headingsAllowed && !HEADING_FREE_CONTAINERS.has(tag);
  const isBlock = tag === 'li' || !!heading || BLOCK_TAGS.has(tag);
  if (isBlock) b.flush();
  for (const child of node.children) walk($, child, b, childHeadingsAllowed);
  if (isBlock) b.flush();
}

function renderBlocks(blocks: Block[]): string {
  let out = '';
  let prev: Block | undefined;
  for (const block of blocks) {
    const line =
      block.kind === 'heading'
        ? `${'#'.repeat(block.level)} ${block.text}`
        : block.kind === 'list'
          ? `${'  '.repeat(block.depth)}- ${block.text.replace(/\n/g, ' ')}`
          : block.text;
    if (prev) {
      const tight = (prev.kind === 'list' && block.kind === 'list') || (prev.kind === 'row' && block.kind === 'row');
      out += tight ? '\n' : '\n\n';
    }
    out += line;
    prev = block;
  }
  return out;
}

function tidyBlocks(blocks: Block[], title: string): Block[] {
  const normalizedTitle = title.toLowerCase();
  const result: Block[] = [];
  for (const block of blocks) {
    const last = result.at(-1);
    if (last && last.kind === block.kind && last.text === block.text) continue;
    if (block.kind === 'heading' && result.length === 0 && block.text.toLowerCase() === normalizedTitle) continue;
    result.push(block);
  }
  // Headings with no content after them (link cards on hub pages) are the content themselves.
  for (let i = result.length - 1; i >= 0 && result[i]!.kind === 'heading'; i--) {
    result[i] = { kind: 'paragraph', text: result[i]!.text };
  }
  return result;
}

function toIsoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

// --- Title ----------------------------------------------------------------------------------

interface TitleCandidate {
  text: string;
  fromHeading: boolean;
  /** A heading that names the site (logo, header), used only when nothing else is found. */
  chrome: boolean;
}

function applyStripPatterns(text: string, patterns: RegExp[]): string {
  return patterns.reduce((value, pattern) => value.replace(pattern, '').trim(), text);
}

/** Site names the page is known to carry: og:site_name, application-name and the text and alt of logos outside the content. */
function siteNameHints($: cheerio.CheerioAPI): string[] {
  const logos = $(LOGO_SELECTOR)
    .toArray()
    .filter(isElement)
    .filter((logo) => $(logo).closest(CONTENT_CONTAINER_SELECTOR).length === 0);
  const values: (string | undefined)[] = [
    $("meta[property='og:site_name']").attr('content'),
    $("meta[name='application-name']").attr('content'),
    ...logos.flatMap((logo) => logoLabels($, logo)),
  ];
  return values
    .map((value) => normalizeInline(value ?? '').toLowerCase())
    .filter((value) => value.length > 0 && value.length <= SITE_NAME_MAX_CHARS);
}

function logoLabels($: cheerio.CheerioAPI, logo: Element): (string | undefined)[] {
  const node = $(logo);
  const imageAlts = node.find('img').toArray().map((img) => $(img).attr('alt'));
  return [node.text(), node.attr('alt'), ...imageAlts];
}

function isChromeHeading(node: ElementSet, text: string, hints: string[]): boolean {
  if (node.closest(CHROME_HEADING_SELECTOR).length > 0) return true;
  return hints.includes(text.toLowerCase());
}

function firstTitleCandidate(
  $: cheerio.CheerioAPI,
  selector: string,
  patterns: RegExp[],
  hints: string[],
): TitleCandidate | undefined {
  for (const element of $(selector).toArray().filter(isElement)) {
    const node = $(element);
    const raw = node.is('meta') ? (node.attr('content') ?? '') : node.text();
    const text = applyStripPatterns(normalizeInline(raw), patterns);
    if (!text) continue;
    const fromHeading = HEADING_TAG.test(element.name);
    if (fromHeading) {
      return { text, fromHeading, chrome: isChromeHeading(node, text, hints) };
    }
    return { text: stripSiteName(text, hints), fromHeading, chrome: false };
  }
  return undefined;
}

/** Joins the kept segments with the separators that sat before them. */
function joinKept(parts: string[], keep: boolean[]): string {
  let out: string | undefined;
  keep.forEach((kept, index) => {
    if (!kept) return;
    const separator = out === undefined ? '' : (parts[2 * index - 1] ?? '');
    out = `${out ?? ''}${separator}${parts[2 * index] ?? ''}`;
  });
  return out ?? '';
}

/**
 * Removes site-name segments from a <title>-style value. Every segment equal to a known name goes,
 * except a leading one followed by a dash ("Site – Tagline"). Without a known name, a strong
 * separator means the last segment is the site. Never returns empty.
 */
function stripSiteName(title: string, hints: string[]): string {
  // With the capturing split, even indexes are text segments and odd indexes are separators.
  const parts = title.split(TITLE_SEPARATOR);
  if (parts.length < 3) return title;
  const segments = parts.filter((_, index) => index % 2 === 0);
  const isHint = segments.map((segment) => hints.includes(segment.trim().toLowerCase()));

  let keep: boolean[];
  if (isHint.some(Boolean)) {
    keep = isHint.map((hint, index) => !hint || (index === 0 && DASH_SEPARATORS.has(parts[1] ?? '')));
  } else if (STRONG_TITLE_SEPARATOR.test(title)) {
    keep = segments.map((_, index) => index < segments.length - 1);
  } else {
    return title;
  }
  return joinKept(parts, keep).trim() || title;
}

function extractTitle($: cheerio.CheerioAPI, config: HtmlConfig): string {
  const patterns = config.titleStripPatterns.map((p) => new RegExp(p, 'u'));
  const hints = siteNameHints($);
  const candidates = config.titleSelectors
    .map((selector) => firstTitleCandidate($, selector, patterns, hints))
    .filter((candidate): candidate is TitleCandidate => candidate !== undefined);
  // A logo heading wins only when no other candidate exists.
  return (candidates.find((candidate) => !candidate.chrome) ?? candidates[0])?.text ?? '';
}

// --- Metadata --------------------------------------------------------------------------------

/** "uk-UA", "uk_UA" and "uk, en" all give "uk". */
function languageSubtag(value: string | undefined): string | undefined {
  return value?.trim().split(/[-_,\s]/)[0]?.toLowerCase() || undefined;
}

function detectLanguage($: cheerio.CheerioAPI): string | undefined {
  return (
    languageSubtag($('html').attr('lang')) ??
    languageSubtag($('meta[http-equiv=content-language]').attr('content')) ??
    languageSubtag($("meta[property='og:locale']").attr('content'))
  );
}

function schemaPageType(typeName: string): SourceType | undefined {
  // Accepts "NewsArticle", "https://schema.org/NewsArticle" and "schema:NewsArticle" alike.
  const name = typeName.split(/[/#:]/).pop() ?? '';
  // Event, SocialEvent, BusinessEvent... all describe something happening, which is the news bucket.
  if (name.endsWith('Event')) return 'news';
  return SCHEMA_PAGE_TYPES.get(name);
}

function collectSchemaTypes(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaTypes(item, out);
    return;
  }
  if (!isRecord(value)) return;
  const type = value['@type'];
  for (const name of Array.isArray(type) ? type : [type]) {
    if (typeof name === 'string') out.push(name);
  }
  collectSchemaTypes(value['@graph'], out);
}

function jsonLdTypes($: cheerio.CheerioAPI): string[] {
  const types: string[] = [];
  $('script[type="application/ld+json"]').each((_, script) => {
    collectSchemaTypes(parseJson($(script).html() ?? ''), types);
  });
  return types;
}

function microdataTypes($: cheerio.CheerioAPI): string[] {
  return $('[itemtype]')
    .toArray()
    .flatMap((element) => ($(element).attr('itemtype') ?? '').split(/\s+/));
}

/** Strong signals only: schema.org types and og:type "event". Anything else is left to the URL rules. */
function detectPageType($: cheerio.CheerioAPI): SourceType | undefined {
  for (const typeName of [...jsonLdTypes($), ...microdataTypes($)]) {
    const type = schemaPageType(typeName);
    if (type) return type;
  }
  const ogType = $("meta[property='og:type']").attr('content')?.trim().toLowerCase();
  return ogType === 'event' ? 'news' : undefined;
}

function readPageMeta($: cheerio.CheerioAPI): PageMeta {
  return {
    language: detectLanguage($),
    canonicalUrl:
      $('link[rel="canonical"]').attr('href') || $('meta[property="og:url"]').attr('content') || undefined,
    description: normalizeInline($('meta[name="description"]').attr('content') ?? '') || undefined,
    publishedAt: toIsoDate(
      $('meta[itemprop="datePublished"]').attr('content') ||
        $('meta[property="article:published_time"]').attr('content') ||
        $('time[datetime]').first().attr('datetime'),
    ),
    modifiedAt: toIsoDate(
      $('meta[itemprop="dateModified"]').attr('content') || $('meta[property="article:modified_time"]').attr('content'),
    ),
    pageType: detectPageType($),
  };
}

// --- Content root ---------------------------------------------------------------------------

/**
 * Every match that is not inside another match. A news listing without <main> is a row of
 * <article> cards; taking the first one indexed one item of the list as the whole page.
 */
function outermost(nodes: Element[]): Element[] {
  const set = new Set(nodes);
  return nodes.filter((node) => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (set.has(parent as Element)) return false;
    }
    return true;
  });
}

function selectContentRoot($: cheerio.CheerioAPI, config: HtmlConfig): ElementSet {
  for (const selector of config.contentSelectors) {
    if (selector === 'body') continue;
    const nodes = $(selector).toArray() as Element[];
    if (nodes.length > 0) return $(outermost(nodes)) as ElementSet;
  }
  return guessContentRoot($);
}

/** A body clone with its link-free lengths; the heuristics work on this copy, never on the document. */
interface PageSnapshot {
  root: Element;
  lengths: LinkFreeLengths;
}

/** Pages without a known content element: a known element holding most of the text, else the main text block. */
function guessContentRoot($: cheerio.CheerioAPI): ElementSet {
  const body = $('body').get(0);
  if (!body) return $('body') as ElementSet;
  const page = strippedBodyClone($, body);
  return $(firstDominantCandidate(page) ?? descendToMainBlock(page.lengths, page.root));
}

/** Clones the body and strips chrome from the clone; keeps the full clone when stripping removed too much. */
function strippedBodyClone($: cheerio.CheerioAPI, body: Element): PageSnapshot {
  const clone = cloneElement($, body);
  const before = measureLinkFree(clone);
  const bodyLength = before.get(clone) ?? 0;
  stripChrome($, clone, before, bodyLength);
  const after = measureLinkFree(clone);
  if ((after.get(clone) ?? 0) >= bodyLength * CHROME_SAFETY_SHARE) return { root: clone, lengths: after };
  const full = cloneElement($, body);
  return { root: full, lengths: measureLinkFree(full) };
}

/** cheerio's clone returns the copy as a one-element set; the set is never empty for a real element. */
function cloneElement($: cheerio.CheerioAPI, element: Element): Element {
  return $(element).clone().get(0) as Element;
}

function isChromeToken(token: string): boolean {
  const normalized = token.toLowerCase().replace(/_/g, '-');
  if (CHROME_WHOLE_TOKENS.has(normalized)) return true;
  const padded = `-${normalized}-`;
  return CHROME_WORDS.some((word) => padded.includes(`-${word}-`));
}

function classTokens(element: Element): string[] {
  return (element.attribs['class'] ?? '').split(/\s+/).filter(Boolean);
}

function isChromeElement(element: Element): boolean {
  if (CHROME_TAGS.has(element.name)) return true;
  const role = element.attribs['role']?.toLowerCase();
  if (role && CHROME_ROLES.has(role)) return true;
  return [...classTokens(element), element.attribs['id'] ?? ''].some(isChromeToken);
}

/** Removes chrome elements whose text is not most of the body. Lengths are measured before any removal. */
function stripChrome($: cheerio.CheerioAPI, root: Element, lengths: LinkFreeLengths, bodyLength: number): void {
  const pageTotal = TEXT_COUNTS.get(root)?.total ?? 0;
  for (const element of descendantElements(root)) {
    if (!isChromeElement(element) && !isLinkBlock(element, pageTotal)) continue;
    if ((lengths.get(element) ?? 0) >= bodyLength * CHROME_KEEP_SHARE) continue;
    $(element).remove();
  }
}

/**
 * The built-in candidates are only ids, classes, the main role and tag names, so a direct check
 * is enough. cheerio's selector queries over a large clone cost far more than the whole parse.
 */
function matchesCandidate(element: Element, selector: string): boolean {
  if (selector.startsWith('#')) return element.attribs['id'] === selector.slice(1);
  if (selector.startsWith('.')) return classTokens(element).includes(selector.slice(1));
  if (selector === '[role=main]') return element.attribs['role'] === 'main';
  return element.name === selector;
}

/** The first candidate, in order, that holds enough of the stripped page's text. */
function firstDominantCandidate(page: PageSnapshot): Element | undefined {
  const pageLength = page.lengths.get(page.root) ?? 0;
  if (pageLength === 0) return undefined;
  const elements = descendantElements(page.root);
  for (const selector of CONTENT_CANDIDATES) {
    const candidate = elements.find((element) => matchesCandidate(element, selector));
    if (candidate && (page.lengths.get(candidate) ?? 0) >= pageLength * CANDIDATE_BODY_SHARE) return candidate;
  }
  return undefined;
}

function dominantChild(lengths: LinkFreeLengths, parent: Element): Element | undefined {
  const total = lengths.get(parent) ?? 0;
  if (total === 0) return undefined;
  return parent.children
    .filter(isElement)
    .find((child) => !DESCENT_STOP_TAGS.has(child.name) && (lengths.get(child) ?? 0) >= total * MAIN_CHILD_SHARE);
}

function descendToMainBlock(lengths: LinkFreeLengths, start: Element): Element {
  let current = start;
  let next = dominantChild(lengths, current);
  while (next) {
    current = next;
    next = dominantChild(lengths, current);
  }
  return current;
}

function liftCaptions($: cheerio.CheerioAPI, root: ElementSet): void {
  root.find('[data-caption]').each((_, element) => {
    const raw = $(element).attr('data-caption');
    if (!raw) return;
    const text = normalizeInline($('<div></div>').html(raw).text());
    if (text) $(element).before($('<p></p>').text(text));
  });
}

/** Replaces each person card with one line: its first text block, a dash, then the rest. */
function flattenCards($: cheerio.CheerioAPI, root: ElementSet, selectors: string[]): void {
  for (const selector of selectors) {
    root.find(selector).each((_, card) => {
      const builder = new BlockBuilder();
      walk($, card, builder);
      builder.flush();
      const lines = builder.blocks.map((b) => b.text.replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (lines.length < 2) return;
      $(card).replaceWith($('<p></p>').text(`${lines[0]} — ${lines.slice(1).join('; ')}`));
    });
  }
}

function removeNoise(root: ElementSet, selectors: string[]): void {
  for (const selector of selectors) {
    try {
      root.find(selector).remove();
    } catch (e) {
      throw new Error(`Invalid html.removeSelectors entry "${selector}": ${(e as Error).message}`);
    }
  }
}

// --- App shells -----------------------------------------------------------------------------

/** Kind of client-side app the page is, or undefined for an ordinary page. */
function detectAppShellKind($: cheerio.CheerioAPI): AppShellKind | undefined {
  const marker = SHELL_KIND_SELECTORS.find(([, selector]) => $(selector).length > 0);
  if (marker) return marker[0];
  return hasNuxtWindowState($) ? 'nuxt' : undefined;
}

/** Nuxt 2 inlines its state as a function, which is never evaluated; only the marker is looked at. */
function hasNuxtWindowState($: cheerio.CheerioAPI): boolean {
  return $('script')
    .toArray()
    .some((script) => ($(script).html() ?? '').includes('window.__NUXT__'));
}

/** Sentences rather than identifiers, links or code. */
function isProse(text: string): boolean {
  const value = text.trim();
  if (/^(?:[a-z]+:\/\/|mailto:|tel:|www\.|\/)/i.test(value)) return false;
  if (/[{}<>]/.test(value) || !/\p{L}/u.test(value)) return false;
  return value.split(/\s+/).length >= 3 || value.length >= 25;
}

function collectProse(value: unknown, key: string, out: string[]): void {
  if (typeof value === 'string') {
    if (!NON_PROSE_KEYS.has(key.toLowerCase()) && isProse(value)) out.push(normalizeInline(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectProse(item, key, out);
    return;
  }
  if (isRecord(value)) {
    for (const [childKey, child] of Object.entries(value)) collectProse(child, childKey, out);
  }
}

function nextPageProps(data: unknown): unknown {
  const props = isRecord(data) ? data['props'] : undefined;
  return isRecord(props) ? props['pageProps'] : undefined;
}

function scriptJson($: cheerio.CheerioAPI, selector: string): unknown {
  return parseJson($(selector).first().html() ?? '');
}

/** Deduplicates and stops at the character budget, keeping the page order. */
function withinBudget(values: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  let total = 0;
  for (const value of values) {
    if (seen.has(value)) continue;
    if (total + value.length > EMBEDDED_MAX_CHARS) break;
    seen.add(value);
    kept.push(value);
    total += value.length;
  }
  return kept;
}

/** Prose recovered from the page data that Next.js and Nuxt ship with the shell (no code is evaluated). */
function embeddedContent($: cheerio.CheerioAPI): string | undefined {
  const values: string[] = [];
  collectProse(nextPageProps(scriptJson($, 'script#__NEXT_DATA__')), '', values);
  collectProse(scriptJson($, 'script#__NUXT_DATA__'), '', values);
  const content = normalizeText(withinBudget(values).join('\n\n'));
  return content.length >= SHELL_MIN_CONTENT_CHARS ? content : undefined;
}

// --- Entry point ----------------------------------------------------------------------------

/** Converts an HTML page into clean, structured text without menus, footers and other chrome. */
export function parseHtml(html: string, config: HtmlConfig): ParsedHtml {
  const $ = cheerio.load(html);

  // Scripts are read before cleanup: removeSelectors may strip <script> tags inside the content root.
  const meta = readPageMeta($);
  const shellKind = detectAppShellKind($);
  const embedded = shellKind ? embeddedContent($) : undefined;
  const title = extractTitle($, config);
  const shellTitle = shellKind ? extractTitle($, { ...config, titleSelectors: ['title'] }) : '';

  const root = selectContentRoot($, config);
  liftCaptions($, root);
  flattenCards($, root, config.cardSelectors);
  removeNoise(root, config.removeSelectors);

  const builder = new BlockBuilder();
  for (const child of root.toArray()) walk($, child, builder);
  builder.flush();

  const rendered = normalizeText(renderBlocks(tidyBlocks(builder.blocks, title)));
  const isShell = shellKind !== undefined && rendered.length < SHELL_MIN_CONTENT_CHARS;
  const content = isShell && embedded !== undefined ? embedded : rendered;
  return {
    title: isShell && shellTitle ? shellTitle : title,
    content,
    links: builder.links,
    appShell: isShell ? shellKind : undefined,
    ...meta,
  };
}
