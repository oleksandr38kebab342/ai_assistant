import type { KnowledgeConfig } from '../config/knowledge.js';
import { categoryFromPath, documentIdFromPath, type UrlClassifier } from './classifier.js';
import { normalizeInline, normalizeText } from './cleaner.js';
import type { ParsedHtml } from './parser.js';
import type { KnowledgeDocument, LoadResult, SkippedSource, SourceType } from './types.js';

/**
 * The document pipeline. A loader reads its source and yields what it read as RawItems, together with
 * what it learned about the source as a whole (a warning, a part it could not read). It decides nothing
 * about the documents. This module turns every item into a document, or explains why it is skipped,
 * in one fixed order:
 *
 *   normalize -> classify -> document_id -> exclude -> minContentChars -> hub tag -> language
 *
 * Every source goes through the same steps, so a rule changed here changes for all of them.
 */

/** What a loader read, before anything is decided about it. */
type RawBody =
  /** A web page, parsed: the loader needs the parse for the page's links and canonical address. */
  | { kind: 'html'; page: ParsedHtml }
  /**
   * Text extracted from a file, a PDF or a CMS item. Too little of it is not worth indexing. `pdf` is
   * set for PDF files: a PDF without a text layer is explained as a scan.
   */
  | { kind: 'text'; title: string; content: string; pdf?: { textPages: number } }
  /** Text written to be indexed (an admin record, a saved link, a database row): kept at any length. */
  | { kind: 'record'; title: string; content: string };

/** One thing a loader read, with where it came from. */
export interface RawItem {
  kind: 'item';
  /** How the item is named in skipped and incomplete: see itemOrigin. */
  origin: string;
  body: RawBody;
  /**
   * Site-relative path ("/pro-instytut/kontakty/"). The site's rules (exclude, sourceTypes, hubPages)
   * and the category are matched against it, and it gives the document id. Absent when the item has
   * no address on the site: an admin record, a file without a url, a database row.
   */
  path?: string;
  /** Link shown to users; '' when there is none. */
  url: string;
  /** Id given by the source (front matter, a host-qualified page, a database key). Otherwise taken from `path`. */
  documentId?: string;
  /** Type given by the source's own config or metadata. Wins over the site's URL rules. */
  sourceType?: SourceType;
  /** Path of the page that links this file. The file belongs to that page's category and inherits its type. */
  linkedFrom?: string;
  language?: string;
  category?: string;
  tags?: string[];
  publishedAt?: string;
  updatedAt?: string;
  /** For a price table that lists several faculties: when the item is classified "price", only this section is kept. */
  ownSection?: RegExp;
}

/** What a loader reports besides its items. */
export type SourceEvent =
  /** Something seen that is not a document and is not a failure of this run (HTTP 404, an invalid record). */
  | { kind: 'skip'; origin: string; reason: string }
  /** An item that exists but could not be read this time. Its document must not be pruned: see runPipeline. */
  | { kind: 'failed'; origin: string; error: string }
  | { kind: 'warning'; message: string }
  /** A part of the source that was not read (directory missing, crawl capped, database down). */
  | { kind: 'incomplete'; reason: string };

export type RawEvent = RawItem | SourceEvent;

/** What every loader is: a source and its context in, raw items and source events out. */
export type Loader<S, C> = (source: S, ctx: C) => AsyncIterable<RawEvent>;

/** What the pipeline needs to decide about an item. A LoaderContext is one. */
export interface PipelineContext {
  config: Pick<KnowledgeConfig, 'minContentChars' | 'defaultLanguage' | 'hubPages'>;
  classifier: UrlClassifier;
}

/**
 * The one naming scheme of skipped and incomplete entries: "<scheme>:<where>". A fetched item is its
 * URL ("https://site/page/"), a local file is its source and its path inside that source
 * ("html-dir:about/index.html", "files:faq.json[2]", "manual:uploads/price.pdf"), a database row is
 * its table ("sql:products").
 */
export function itemOrigin(scheme: 'html-dir' | 'files' | 'manual' | 'sql', where: string): string {
  return `${scheme}:${where}`;
}

export function emptyResult(): LoadResult {
  return { documents: [], skipped: [], warnings: [], incomplete: [] };
}

/**
 * A navigation page: almost all of its text is links, and there is little of it. "Вартість
 * навчання" is 64 characters naming two other pages; in a three-chunk context it took a slot from
 * the price table it links to. Both conditions matter: "Кафедри" and "Видатні випускники" are just
 * as link-dense, but there the link text itself (department names, graduates) is the answer.
 * Measured over the 198 mirrored pages, link share splits cleanly at 0.75 and the pages above 0.8
 * that are also shorter than 300 characters are exactly the menus and hubs.
 */
const HUB_LINK_SHARE = 0.8;
const HUB_MAX_CHARS = 300;

export function isHubPage(parsed: Pick<ParsedHtml, 'content' | 'links'>): boolean {
  if (!parsed.content.length || parsed.content.length >= HUB_MAX_CHARS) return false;
  const linkChars = parsed.links.reduce((sum, link) => sum + link.text.length, 0);
  return linkChars / parsed.content.length >= HUB_LINK_SHARE;
}

/**
 * Types that describe a page itself rather than the files it links to. A staff page linking a
 * yearly plan does not make that plan a list of staff; inheriting "teacher" once let a 7-chunk PDF
 * crowd out the administration page in the search reserved for questions about people.
 */
const PAGE_ONLY_TYPES = new Set<SourceType>(['teacher', 'contact']);

/**
 * Keeps the preamble (title, column header) and the section whose heading matches `own`. A table
 * without such a heading is returned whole: better quote a neighbour than lose our own rows.
 */
export function keepOwnSection(content: string, own: RegExp): string {
  const lines = content.split('\n');
  const headings = lines.flatMap((line, i) => (/^##\s/.test(line) ? [i] : []));
  const start = headings.find((i) => own.test(lines[i]!));
  if (start === undefined) return content;
  const end = headings.find((i) => i > start) ?? lines.length;
  return [...lines.slice(0, headings[0]), ...lines.slice(start, end)].join('\n');
}

/** The type: the source's own, then the site's URL rules, then the page metadata or the linking page, then the default. */
function classify(item: RawItem, ctx: PipelineContext): SourceType {
  const { classifier } = ctx;
  if (item.sourceType) return item.sourceType;
  const byRule = item.path !== undefined ? classifier.match(item.path) : undefined;
  if (byRule) return byRule;
  if (item.body.kind === 'html' && item.body.page.pageType) return item.body.page.pageType;
  if (item.linkedFrom !== undefined) {
    const referrer = classifier.sourceType(item.linkedFrom);
    if (!PAGE_ONLY_TYPES.has(referrer)) return referrer;
  }
  return classifier.defaultType;
}

type PipelineOutcome = { kind: 'document'; document: KnowledgeDocument } | { kind: 'skipped'; skipped: SkippedSource };

/** One item through the pipeline. */
export function processItem(item: RawItem, ctx: PipelineContext): PipelineOutcome {
  const { body } = item;
  const skip = (reason: string): PipelineOutcome => ({ kind: 'skipped', skipped: { source: item.origin, reason } });

  // 1. normalize
  const page = body.kind === 'html' ? body.page : undefined;
  const content = normalizeText(body.kind === 'html' ? body.page.content : body.content);
  const title = normalizeInline(body.kind === 'html' ? body.page.title : body.title) || item.path || '';
  // 2. classify
  const sourceType = classify(item, ctx);
  // 3. document_id
  const documentId = item.documentId ?? (item.path !== undefined ? documentIdFromPath(item.path) : undefined);
  if (documentId === undefined) throw new Error(`${item.origin}: an item without a path needs a documentId`);
  // 4. exclude
  if (item.path !== undefined && ctx.classifier.isExcluded(item.path)) return skip('excluded by config');
  // 5. minContentChars (the text read, before a price table is cut to its own section)
  if (body.kind !== 'record' && content.length < ctx.config.minContentChars) {
    if (body.kind === 'text' && body.pdf) return skip(body.pdf.textPages ? 'too little text in PDF' : 'PDF has no text layer (scanned?)');
    return skip(`too little content (${content.length} chars)`);
  }
  // 6. hub tag
  const hub =
    (page !== undefined && isHubPage(page)) ||
    (item.path !== undefined && ctx.config.hubPages.some((pattern) => new RegExp(pattern).test(item.path!)));
  const tags = hub ? [...(item.tags ?? []), 'hub'] : item.tags;
  // 7. language
  const language = item.language ?? page?.language ?? ctx.config.defaultLanguage;

  const categoryPath = item.linkedFrom ?? item.path;
  return {
    kind: 'document',
    document: {
      document_id: documentId,
      title,
      url: item.url,
      content: item.ownSection && sourceType === 'price' ? keepOwnSection(content, item.ownSection) : content,
      source_type: sourceType,
      language,
      category: item.category ?? (categoryPath !== undefined ? categoryFromPath(categoryPath) : undefined),
      ...(tags ? { tags } : {}),
      published_at: page?.publishedAt ?? item.publishedAt,
      updated_at: page?.modifiedAt ?? item.updatedAt,
    },
  };
}

/**
 * Runs a loader's events through the pipeline. The `incomplete` policy lives here: an item that
 * exists but could not be read is skipped and makes the result incomplete, so the next update does
 * not take its missing document for a deleted one and prune it.
 */
export async function runPipeline(events: AsyncIterable<RawEvent>, ctx: PipelineContext): Promise<LoadResult> {
  const result = emptyResult();
  for await (const event of events) {
    switch (event.kind) {
      case 'item': {
        const outcome = processItem(event, ctx);
        if (outcome.kind === 'document') result.documents.push(outcome.document);
        else result.skipped.push(outcome.skipped);
        break;
      }
      case 'skip':
        result.skipped.push({ source: event.origin, reason: event.reason });
        break;
      case 'failed':
        result.skipped.push({ source: event.origin, reason: `read error: ${event.error}` });
        result.incomplete.push(`${event.origin}: ${event.error}`);
        break;
      case 'warning':
        result.warnings.push(event.message);
        break;
      case 'incomplete':
        result.incomplete.push(event.reason);
        break;
    }
  }
  return result;
}
