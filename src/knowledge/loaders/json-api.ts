import * as cheerio from 'cheerio';
import { setTimeout as sleep } from 'node:timers/promises';
import type { JsonApiPagination, SourceConfig } from '../../config/knowledge.js';
import type { SecretReader } from '../../config/secrets.js';
import { fetchExternal, OutboundError, type ExternalResponse } from '../../http/outbound.js';
import { documentIdFromPath } from '../classifier.js';
import { normalizeInline, normalizeText } from '../cleaner.js';
import { parseHtml } from '../parser.js';
import type { RawEvent, RawItem, SourceEvent } from '../pipeline.js';
import type { LoaderContext } from './common.js';

type JsonApiSource = Extract<SourceConfig, { type: 'json-api' }>;
type Fields = JsonApiSource['fields'];
type TextFormat = 'text' | 'html' | 'markdown';

/** The source with its preset merged in: every field the loader reads has a value. */
interface ResolvedJsonApiSource extends Omit<JsonApiSource, 'itemsPath' | 'textFormat' | 'pagination'> {
  itemsPath: string;
  textFormat: TextFormat;
  pagination: JsonApiPagination;
}

interface PresetDefaults {
  itemsPath?: string;
  fields: Fields;
  textFormat?: TextFormat;
  pagination?: JsonApiPagination;
}

/** Plain objects, merged under the configured values by resolveJsonApiSource. */
const PRESETS: Record<NonNullable<JsonApiSource['preset']>, PresetDefaults> = {
  'wp-rest': {
    itemsPath: '',
    fields: {
      id: 'id',
      title: 'title.rendered',
      text: 'content.rendered',
      url: 'link',
      updatedAt: 'modified_gmt',
      publishedAt: 'date_gmt',
    },
    textFormat: 'html',
    pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 100, start: 1, totalPagesHeader: 'x-wp-totalpages' },
  },
  // Strapi v4 answers with "attributes" around each field: a v4 source overrides these paths with the prefix.
  strapi: {
    itemsPath: 'data',
    fields: { id: 'documentId', title: 'title', text: 'content', updatedAt: 'updatedAt', publishedAt: 'publishedAt' },
    pagination: { type: 'page', param: 'pagination[page]', sizeParam: 'pagination[pageSize]', size: 100, start: 1 },
  },
  directus: {
    itemsPath: 'data',
    fields: { id: 'id', title: 'title', text: 'content', updatedAt: 'date_updated' },
    pagination: { type: 'offset', param: 'offset', sizeParam: 'limit', size: 100 },
  },
  // Content Delivery API: /spaces/{space}/environments/{env}/entries?content_type=…&locale=…, with
  // "Authorization: Bearer env:CONTENTFUL_TOKEN". Rich text fields are documents, read as plain text.
  // Entries have no address of their own: give urlTemplate ("https://site.com/{fields.slug}").
  contentful: {
    itemsPath: 'items',
    fields: { id: 'sys.id', title: 'fields.title', text: 'fields.body', updatedAt: 'sys.updatedAt', publishedAt: 'sys.createdAt', language: 'sys.locale' },
    pagination: { type: 'offset', param: 'skip', sizeParam: 'limit', size: 100 },
  },
  // Umbraco Delivery API (v12+): /umbraco/delivery/api/v2/content?filter=contentType:…, with
  // "Api-Key: env:UMBRACO_API_KEY" when the API is protected. The rich text editor's value is
  // { markup, blocks }; its markup is read as HTML. route.path resolves against the API's host.
  umbraco: {
    itemsPath: 'items',
    fields: { id: 'id', title: 'name', text: 'properties.bodyText', url: 'route.path', updatedAt: 'updateDate', publishedAt: 'createDate' },
    textFormat: 'html',
    pagination: { type: 'offset', param: 'skip', sizeParam: 'take', size: 100 },
  },
};

/** Preset defaults under the configured values: a configured field, pagination or format wins. */
export function resolveJsonApiSource(source: JsonApiSource): ResolvedJsonApiSource {
  const preset = source.preset ? PRESETS[source.preset] : undefined;
  return {
    ...source,
    itemsPath: source.itemsPath ?? preset?.itemsPath ?? '',
    textFormat: source.textFormat ?? preset?.textFormat ?? 'text',
    pagination: source.pagination ?? preset?.pagination ?? { type: 'none' },
    fields: { ...preset?.fields, ...source.fields },
  };
}

/** The value at a dotted path; numeric segments index arrays ("attributes.blocks.0.body"). */
function valueAt(root: unknown, path: string): unknown {
  let current: unknown = root;
  if (path === '') return current;
  for (const segment of path.split('.')) {
    if (Array.isArray(current)) {
      current = /^\d+$/.test(segment) ? current[Number(segment)] : undefined;
    } else if (current !== null && typeof current === 'object' && Object.hasOwn(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** A string or a finite number as text; objects, arrays, booleans and null are not values. */
function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function fieldValue(item: unknown, path: string | undefined): string | undefined {
  return path === undefined ? undefined : scalar(valueAt(item, path));
}

/** Block nodes of a Contentful rich text document: each starts a new line. */
const RICH_TEXT_BLOCK = /^(paragraph|heading-\d|list-item|blockquote|table-row|table-cell|hr)$/;

/** A Contentful rich text node as plain text: text nodes in order, blocks on lines of their own. */
function richText(node: unknown): string {
  if (node === null || typeof node !== 'object') return '';
  const { nodeType, value, content } = node as { nodeType?: unknown; value?: unknown; content?: unknown };
  if (nodeType === 'text') return typeof value === 'string' ? value : '';
  const inner = Array.isArray(content) ? content.map(richText).join('') : '';
  return typeof nodeType === 'string' && RICH_TEXT_BLOCK.test(nodeType) ? `${inner}\n` : inner;
}

/**
 * The text of a field. Besides strings: Umbraco's rich text value { markup } (HTML), and a Contentful
 * rich text document (nodeType "document"), which is read as plain text. `html` says how to clean it.
 */
function textValue(item: unknown, path: string, format: TextFormat): { raw: string; html: boolean } | undefined {
  const value = valueAt(item, path);
  const plain = scalar(value);
  if (plain !== undefined) return { raw: plain, html: format === 'html' };
  if (value !== null && typeof value === 'object') {
    const { markup, nodeType } = value as { markup?: unknown; nodeType?: unknown };
    if (typeof markup === 'string') return { raw: markup, html: true };
    if (nodeType === 'document') return { raw: richText(value), html: false };
  }
  return undefined;
}

/** An absolute http(s) URL, resolved against the source URL when relative. Other schemes are not links. */
function webUrl(value: string, base: URL): URL | undefined {
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.hash = '';
    return url;
  } catch {
    return undefined;
  }
}

/** "{slug}" placeholders take the item value at that path; the values are escaped as URL parts. */
function fromTemplate(template: string, item: unknown): string {
  return template.replace(/\{([^{}]+)\}/g, (_match, path: string) =>
    // Slashes survive, so a CMS route ("/blog/post/") can fill a path; "?" and "#" stay encoded.
    encodeURIComponent(scalar(valueAt(item, path)) ?? '').replace(/%2F/gi, '/'),
  );
}

/** Plain text of an HTML fragment. The configured content selectors decide; cheerio's text is the fallback. */
function htmlToText(html: string, ctx: LoaderContext): string {
  const content = parseHtml(html, ctx.config.html).content;
  if (content) return content;
  const $ = cheerio.load(html);
  $('script, style').remove();
  return normalizeText($('body').text());
}

/** ISO 8601 in UTC. WordPress's *_gmt values carry no zone, and they are UTC. */
function isoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const zoned = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const date = new Date(zoned);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * One API item as the pipeline's input, or the skip event it earns when it has neither an id nor a
 * usable URL. The item's address is its URL path; the site's rules are applied by the pipeline.
 */
function itemFromApi(item: unknown, source: ResolvedJsonApiSource, base: URL, ctx: LoaderContext): RawItem | SourceEvent {
  const { fields } = source;
  const id = fieldValue(item, fields.id);
  const link = fieldValue(item, fields.url) || (source.urlTemplate ? fromTemplate(source.urlTemplate, item) : undefined);
  const itemUrl = link ? webUrl(link, base) : undefined;
  // The item's own address is its id, like a crawled page's. Plain-permalink WordPress links ("/?p=12")
  // all share the path "/", so for those the id is the collection path plus the item id.
  const urlId =
    itemUrl && itemUrl.pathname !== '/' && itemUrl.search === '' ? documentIdFromPath(`/${itemUrl.host}${itemUrl.pathname}`) : undefined;
  const reference = itemUrl?.href ?? id ?? `${base.origin}${base.pathname}`;
  if (!urlId && !id) return { kind: 'skip', origin: reference, reason: 'item has neither an id nor a usable URL' };

  const textPaths = fields.text === undefined ? [] : Array.isArray(fields.text) ? fields.text : [fields.text];
  const content = textPaths
    .map((path) => {
      const text = textValue(item, path, source.textFormat);
      if (text === undefined) return '';
      return text.html ? htmlToText(text.raw, ctx) : normalizeText(text.raw);
    })
    .filter(Boolean)
    .join('\n\n');
  const rawTitle = fieldValue(item, fields.title) ?? '';
  const titleText = source.textFormat === 'html' ? cheerio.load(rawTitle).text() : rawTitle;
  const title = normalizeInline(titleText) || itemUrl?.href || id || reference;
  const path = itemUrl && itemUrl.pathname !== '/' ? itemUrl.pathname : undefined;
  const collection = base.pathname.replace(/\/+$/, '');

  return {
    kind: 'item',
    origin: reference,
    body: { kind: 'text', title, content },
    url: itemUrl?.href ?? '',
    path,
    documentId: urlId ?? documentIdFromPath(`/${base.host}${collection}/${id}`),
    // An item with no page of its own (no URL, or the site root) has no path for the pipeline: its
    // category and the exclude/hub rules do not apply. The URL rules still see it as "/", as they always did.
    sourceType: source.sourceType ?? (path === undefined ? ctx.classifier.match('/') : undefined),
    language: fieldValue(item, fields.language) || source.language || undefined,
    publishedAt: isoDate(fieldValue(item, fields.publishedAt)),
    updatedAt: isoDate(fieldValue(item, fields.updatedAt)),
  };
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** The rel="next" target of a Link header, resolved against the URL that answered. */
function nextLink(header: string | null, from: URL): URL | undefined {
  for (const part of (header ?? '').split(/,(?=\s*<)/)) {
    const match = /^\s*<([^>]*)>(.*)$/.exec(part);
    const rel = match ? /rel\s*=\s*"?([^";]*)"?/i.exec(match[2]!)?.[1] : undefined;
    if (match && rel?.split(/\s+/).includes('next')) return new URL(match[1]!, from);
  }
  return undefined;
}

/**
 * Reads a headless CMS or any REST endpoint returning JSON. GET only. Every request stays on the
 * source's origin, and redirects are refused, so the configured headers (tokens) never leave it.
 * A failure stops this source and is reported as incomplete, with the documents read so far kept.
 */
export async function* jsonApiItems(source: JsonApiSource, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const secrets: SecretReader = ctx.secrets ?? (() => undefined);
  if (!/^https?:\/\//i.test(source.url)) {
    yield { kind: 'incomplete', reason: `json-api ${source.url}: only http and https URLs are read` };
    return;
  }
  const base = new URL(source.url);
  const label = `${base.origin}${base.pathname}`;
  const fail = (reason: string): RawEvent[] => [
    { kind: 'warning', message: `json-api ${label}: ${reason}` },
    { kind: 'incomplete', reason: `json-api ${label}: ${reason}` },
  ];

  // A missing secret is reported by name, never by value, and nothing is fetched without it.
  const headers: Record<string, string> = { Accept: 'application/json' };
  const unset: string[] = [];
  for (const [name, value] of Object.entries(source.headers)) {
    if (!value.startsWith('env:')) {
      headers[name] = value;
      continue;
    }
    const secret = secrets(value.slice(4));
    if (secret) headers[name] = secret;
    else unset.push(value.slice(4));
  }
  if (unset.length) {
    yield* fail(`environment variable ${unset.join(', ')} is not set`);
    return;
  }

  const resolved = resolveJsonApiSource(source);
  const pagination = resolved.pagination;
  const maxBytes = source.maxResponseMb * 1024 * 1024;

  const getJson = async (url: URL): Promise<{ body: unknown; headers: Headers }> => {
    if (url.origin !== base.origin) throw new Error(`link to another origin (${url.origin}) is not followed`);
    let res: ExternalResponse;
    try {
      // No redirects: a 3xx answer comes back as it is and is refused below, so the headers never follow one.
      res = await fetchExternal(url, {
        privateOrigin: source.allowPrivateNetworks ? base.origin : undefined,
        timeoutMs: source.timeoutMs,
        userAgent: source.userAgent,
        headers,
        maxBytes,
        maxRedirects: 0,
        // The type is checked before the body is read.
        accept: /json/,
      });
    } catch (error) {
      if (error instanceof OutboundError && error.code === 'too_large') throw new Error(`response larger than ${source.maxResponseMb} MB`);
      if (error instanceof OutboundError && error.code === 'unexpected_type') {
        throw new Error(`response is not JSON (content-type: ${error.contentType || 'none'})`);
      }
      throw error;
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`redirect (HTTP ${res.status}) is refused`);
    if (!res.ok) throw new HttpStatusError(res.status);
    try {
      return { body: JSON.parse(new TextDecoder().decode(res.body)), headers: res.headers };
    } catch {
      throw new Error('response is not valid JSON');
    }
  };

  // Configured query parameters go to every request; a parameter the server's own link already has is kept.
  const withQuery = (url: URL, params: Record<string, string> = {}): URL => {
    for (const [name, value] of Object.entries(source.query)) {
      if (!url.searchParams.has(name)) url.searchParams.set(name, value);
    }
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url;
  };

  const pageParams = (pageNo: number, offset: number): Record<string, string> => {
    if (pagination.type === 'page') {
      return {
        [pagination.param]: String(pageNo),
        ...(pagination.sizeParam !== undefined && pagination.size !== undefined
          ? { [pagination.sizeParam]: String(pagination.size) }
          : {}),
      };
    }
    if (pagination.type === 'offset') {
      return { [pagination.param]: String(offset), [pagination.sizeParam]: String(pagination.size) };
    }
    return {};
  };

  const firstPage = pagination.type === 'page' ? pagination.start : 1;
  let url: URL | undefined = withQuery(new URL(base.href), pageParams(firstPage, 0));
  let pageNo = firstPage;
  let offset = 0;
  let pages = 0;
  let items = 0;
  const visited = new Set<string>(url ? [url.href] : []);

  while (url) {
    if (pages >= source.maxPages) {
      yield* fail(`stopped at maxPages=${source.maxPages}, more pages not read`);
      break;
    }
    if (pages > 0 && source.delayMs) await sleep(source.delayMs);
    pages++;

    let response: { body: unknown; headers: Headers };
    try {
      response = await getJson(url);
    } catch (error) {
      // WordPress answers 400 for a page past the last one: that is the end of the collection, not a failure.
      if (error instanceof HttpStatusError && error.status === 400 && pagination.type === 'page' && pageNo > firstPage) break;
      yield* fail((error as Error).message);
      break;
    }

    const array = valueAt(response.body, resolved.itemsPath);
    if (!Array.isArray(array)) {
      yield* fail(`item list "${resolved.itemsPath}" is not an array`);
      break;
    }

    let capped = false;
    for (const item of array) {
      if (items >= source.maxItems) {
        capped = true;
        break;
      }
      items++;
      yield itemFromApi(item, resolved, base, ctx);
    }

    let next: URL | undefined;
    try {
      switch (pagination.type) {
        case 'none':
          break;
        case 'page': {
          // Without the header the run goes on until a page is empty. A short page is not the end: a CMS may
          // cap the page size below the one asked for (Directus QUERY_LIMIT_MAX), and stopping there would
          // report a partial collection as complete, so a full rebuild would drop the rest.
          const totalHeader = pagination.totalPagesHeader ? response.headers.get(pagination.totalPagesHeader) : null;
          const lastPage = totalHeader !== null && pageNo >= Number(totalHeader);
          if (array.length > 0 && !lastPage) {
            pageNo++;
            next = withQuery(new URL(base.href), pageParams(pageNo, 0));
          }
          break;
        }
        case 'offset':
          // Only an empty page ends the collection, for the same reason as above.
          if (array.length > 0) {
            offset += array.length;
            next = withQuery(new URL(base.href), pageParams(0, offset));
          }
          break;
        case 'cursor': {
          const cursor = scalar(valueAt(response.body, pagination.cursorPath));
          if (cursor) {
            next = /^https?:\/\//i.test(cursor)
              ? withQuery(new URL(cursor))
              : withQuery(new URL(base.href), { [pagination.param]: cursor });
          }
          break;
        }
        case 'link-header': {
          const link = nextLink(response.headers.get('link'), url);
          if (link) next = withQuery(link);
          break;
        }
      }
    } catch (error) {
      yield* fail(`cannot follow the next page: ${(error as Error).message}`);
      break;
    }

    // A cap that stops a run with data still on the server is incomplete: the rest is unknown, not deleted.
    if (items >= source.maxItems && (capped || next)) {
      yield* fail(`stopped at maxItems=${source.maxItems}, more items not read`);
      break;
    }
    // A server that hands back the same cursor or next link would loop until maxPages.
    if (next && visited.has(next.href)) {
      yield* fail(`pagination repeated ${next.href}; stopped`);
      break;
    }
    if (next) visited.add(next.href);
    url = next;
  }
}
