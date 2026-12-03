import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { DEFAULT_USER_AGENT } from '../http/outbound.js';
import { SOURCE_TYPES } from '../knowledge/types.js';

const sourceType = z.enum(SOURCE_TYPES);

const htmlDirSource = z.object({
  type: z.literal('html-dir'),
  enabled: z.boolean().default(true),
  path: z.string(),
  /** Used to turn file paths / canonical links into site-relative URLs. */
  baseUrl: z.url().optional(),
});

const crawlerSource = z.object({
  type: z.literal('crawler'),
  enabled: z.boolean().default(true),
  startUrl: z.url().optional(),
  /** Several single pages crawled the same way, e.g. the departments' programme pages. */
  startUrls: z.array(z.url()).default([]),
  /** Store absolute URLs as the document source; needed when crawling another site. */
  absoluteUrls: z.boolean().default(false),
  /**
   * Index PDFs linked from these pages (documents.followLinks must be on too). The departments'
   * pages link 150-page accreditation self-assessments, ~850 chunks of material no visitor asks
   * about, which would compete with every answer.
   */
  followLinks: z.boolean().default(true),
  /**
   * Other hosts this crawl may follow links to: "blog.site.com" exactly, or "*.site.com" for
   * site.com and any subdomain (same semantics as documents.allowedHosts). Pages from such a host
   * keep their host in the document id. The sitemap is still read from the start host only: list
   * another host in startUrls to read its sitemap.
   */
  allowedHosts: z.array(z.string()).default([]),
  /** Overrides the URL-pattern classification for every page of this source. */
  sourceType: sourceType.optional(),
  useSitemap: z.boolean().default(true),
  maxPages: z.number().int().positive().default(500),
  delayMs: z.number().int().min(0).default(300),
  timeoutMs: z.number().int().positive().default(20_000),
  userAgent: z.string().default(DEFAULT_USER_AGENT),
  /**
   * The administrator allows a loopback/private address (an intranet site) for the start URL's origin
   * only: allowedHosts, sitemap children and links elsewhere keep the block-list. Link-local (cloud
   * metadata) stays blocked. Never set by the /setup wizard. See docs/SECURITY.md.
   */
  allowPrivateNetworks: z.boolean().default(false),
});

const filesSource = z.object({
  type: z.literal('files'),
  enabled: z.boolean().default(true),
  path: z.string(),
});

const sqlIdentifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'SQL identifier expected');

/**
 * Column names that look like personal or secret data. The name is lowercased, with camelCase and
 * other separators turned into "_" (userEmail -> user_email, e-mail -> e_mail). Long words match
 * anywhere in the name; short ones (tel, mail, card, ...) only as a whole word, so "title",
 * "hotel_name" and "automobile" are not flagged.
 */
const SENSITIVE_COLUMN =
  /email|phone|passw|passport|address|token|secret|iban|birth|api_?key|street|(?:^|_)(?:tel|mail|mobile|pwd|dob|ssn|card|salt|hash|tax_(?:id|no|number|code))\d*(?=_|$)/;

export function isSensitiveColumn(name: string): boolean {
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase();
  return SENSITIVE_COLUMN.test(normalized);
}

/**
 * Words that may not appear outside string literals. The first group reads other tables or runs
 * statements; the second would collide with the ORDER BY / LIMIT the loader appends.
 */
const WHERE_FORBIDDEN_WORDS = new Set([
  'UNION', 'SELECT', 'FROM', 'JOIN', 'INTO', 'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE',
  'EXEC', 'EXECUTE', 'WITH', 'PRAGMA', 'ATTACH', 'DETACH', 'GRANT', 'LOAD_FILE', 'OUTFILE', 'SLEEP',
  'BENCHMARK', 'WAITFOR',
  'ORDER', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'LOCK', 'RETURNING', 'SET', 'VALUES',
  'TRUNCATE', 'MERGE',
]);
/** Characters that have no place in a simple filter. Checked everywhere, literals included. */
const WHERE_FORBIDDEN_TEXT = [';', '--', '/*', '*/', '#', '`', '"', '\\'];
/**
 * Tokens of the allowed grammar: quoted literals (with '' as the escape), dotted identifiers, numbers,
 * comparison operators, parentheses and commas. Spaces are only ASCII, so no other whitespace can
 * hide a token boundary from the database. A number cannot run into a letter: "1e1UNION" is the
 * number 1e1 followed by UNION to MySQL and PostgreSQL, so it is refused here, not split in two.
 */
const WHERE_TOKEN =
  /[ \t\r\n]+|'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*|\d+(?:\.\d+)?(?![A-Za-z0-9_.])|<>|!=|<=|>=|[=<>(),]/y;
/** Keywords after which "(" opens a list, not a function call: "id IN (1, 2)". */
const WHERE_KEYWORDS_BEFORE_PAREN = new Set(['AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'BETWEEN']);

/**
 * Returns the reason a WHERE clause is refused, or undefined when it is a simple filter. Allowed:
 * comparisons, AND/OR/NOT/IS/IN/LIKE/BETWEEN, column names, numbers, literals, parentheses. Not
 * allowed: subqueries, function calls, statements, comments, double quotes and backslashes (the
 * database may read those differently from this tokenizer).
 */
export function validateWhere(where: string): string | undefined {
  if (where.trim() === '') return 'where is empty';
  for (const text of WHERE_FORBIDDEN_TEXT) {
    if (where.includes(text)) return `where must not contain ${JSON.stringify(text)}`;
  }
  const tokens: string[] = [];
  let pos = 0;
  while (pos < where.length) {
    WHERE_TOKEN.lastIndex = pos;
    const match = WHERE_TOKEN.exec(where);
    if (!match) {
      return where[pos] === "'"
        ? 'where has an unclosed string literal'
        : `where has a character not allowed here: "${where[pos]}"`;
    }
    if (!/^[ \t\r\n]/.test(match[0])) tokens.push(match[0]);
    pos += match[0].length;
  }
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1];
    if (token === '(') {
      depth++;
      if (next !== undefined && /^(SELECT|WITH)$/i.test(next)) return 'where must not contain a subquery';
    } else if (token === ')') {
      if (--depth < 0) return 'where has unbalanced parentheses';
    } else if (/^[A-Za-z_]/.test(token)) {
      for (const part of token.split('.')) {
        if (WHERE_FORBIDDEN_WORDS.has(part.toUpperCase())) return `keyword ${part.toUpperCase()} is not allowed in where`;
      }
      if (next === '(' && !WHERE_KEYWORDS_BEFORE_PAREN.has(token.toUpperCase())) {
        return `function call ${token}(...) is not allowed in where`;
      }
    }
  }
  return depth === 0 ? undefined : 'where has unbalanced parentheses';
}

/** {column} placeholders, as the loader renders them. */
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const sqlTable = z
  .object({
    table: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/, 'table name expected'),
    primaryKey: sqlIdentifier.default('id'),
    updatedAt: sqlIdentifier.optional(),
    /** The allowlist: the only columns that reach the text and metadata of a document. */
    columns: z.array(sqlIdentifier).min(1),
    /** Optional filter authored by the administrator: a simple condition, see validateWhere. */
    where: z
      .string()
      .max(500)
      .superRefine((value, ctx) => {
        const error = validateWhere(value);
        if (error) ctx.addIssue({ code: 'custom', message: error });
      })
      .optional(),
    limit: z.number().int().min(1).max(10_000).default(1000),
    /** Row template; {column} placeholders are replaced with values. */
    template: z.string().min(3),
    titleColumn: sqlIdentifier.optional(),
    urlTemplate: z.string().max(500).optional(),
    sourceType: sourceType.default('other'),
    language: z.string().optional(),
    /** Columns whose names look like personal data (SENSITIVE_COLUMN) and that are indexed anyway. */
    allowSensitiveColumns: z.array(sqlIdentifier).default([]),
    /** Masks e-mail addresses and phone numbers in the text and title of each document. */
    maskPii: z.boolean().default(true),
  })
  .superRefine((table, ctx) => {
    // Placeholders may name the primary key and updatedAt too: both are selected for the metadata.
    const known = new Set([table.primaryKey, ...(table.updatedAt ? [table.updatedAt] : []), ...table.columns]);
    const reference = (field: 'template' | 'urlTemplate', text: string | undefined): void => {
      for (const match of (text ?? '').matchAll(PLACEHOLDER)) {
        const column = match[1]!;
        if (!known.has(column)) {
          ctx.addIssue({ code: 'custom', path: [field], message: `${field} uses column "${column}", which is not in columns` });
        }
      }
    };
    reference('template', table.template);
    reference('urlTemplate', table.urlTemplate);
    if (table.titleColumn && !known.has(table.titleColumn)) {
      ctx.addIssue({ code: 'custom', path: ['titleColumn'], message: `titleColumn "${table.titleColumn}" is not in columns` });
    }
    const allowed = new Set(table.allowSensitiveColumns);
    const checkSensitive = (column: string, path: (string | number)[]): void => {
      if (isSensitiveColumn(column) && !allowed.has(column)) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: `column "${column}" looks like personal data; list it in allowSensitiveColumns to index it`,
        });
      }
    };
    table.columns.forEach((column, index) => checkSensitive(column, ['columns', index]));
    if (table.titleColumn) checkSensitive(table.titleColumn, ['titleColumn']);
    // The key ends up in the document id and in the sql:// URL shown as a source.
    checkSensitive(table.primaryKey, ['primaryKey']);
  });

const sqlSource = z.object({
  type: z.literal('sql'),
  enabled: z.boolean().default(true),
  driver: z.enum(['sqlite', 'postgres', 'mysql', 'mssql']).default('sqlite'),
  /** SQLite file path, or env:NAME for a connection string read from the environment. */
  connection: z.string().min(1),
  tables: z.array(sqlTable).min(1),
});

const httpUrl = z.url().refine((value) => /^https?:\/\//i.test(value), 'http or https URL expected');

const jsonApiFields = z.object({
  /** Dotted paths; numeric segments index arrays: "attributes.blocks.0.body". */
  id: z.string().optional(),
  title: z.string().optional(),
  /** One path, or several joined with a blank line. */
  text: z.union([z.string(), z.array(z.string())]).optional(),
  url: z.string().optional(),
  updatedAt: z.string().optional(),
  publishedAt: z.string().optional(),
  language: z.string().optional(),
});

/**
 * Pages through a collection. Defaults come from the preset when one is named, otherwise "none";
 * a pagination object written in the config replaces the preset's whole object.
 */
const jsonApiPagination = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({
    type: z.literal('page'),
    param: z.string().default('page'),
    /** Sent with every page only when the size is also set. */
    sizeParam: z.string().optional(),
    size: z.number().int().positive().optional(),
    start: z.number().int().min(0).default(1),
    /** Response header with the page count (WordPress: x-wp-totalpages). */
    totalPagesHeader: z.string().optional(),
  }),
  z.object({
    type: z.literal('offset'),
    param: z.string().default('offset'),
    sizeParam: z.string().default('limit'),
    size: z.number().int().positive().default(100),
  }),
  z.object({
    type: z.literal('cursor'),
    /** Dotted path in the response body to the next cursor, or to the next absolute URL. */
    cursorPath: z.string().min(1),
    param: z.string().default('cursor'),
  }),
  z.object({ type: z.literal('link-header') }),
]);

export type JsonApiPagination = z.infer<typeof jsonApiPagination>;

const jsonApiSource = z.object({
  type: z.literal('json-api'),
  enabled: z.boolean().default(true),
  /** Field and pagination defaults for a known CMS; the config below overrides them. */
  preset: z.enum(['wp-rest', 'strapi', 'directus', 'contentful', 'umbraco']).optional(),
  /** First page or collection endpoint. Only GET, and only within this origin. */
  url: httpUrl,
  /** A value "env:NAME" is read from the environment; a missing variable means nothing is fetched. */
  headers: z.record(z.string(), z.string()).default({}),
  /** Extra query parameters, added to every request (Strapi populate, Directus filter). */
  query: z.record(z.string(), z.string()).default({}),
  /** Dotted path to the item array in the response. "" or absent: the response itself (preset default if any). */
  itemsPath: z.string().optional(),
  fields: jsonApiFields.default({}),
  /** Item link template; {path} is replaced by the item value at that dotted path. Used when fields.url is absent. */
  urlTemplate: z.string().max(500).optional(),
  /** "html" items are converted to plain text. Defaults to "text" unless the preset says otherwise. */
  textFormat: z.enum(['text', 'html', 'markdown']).optional(),
  pagination: jsonApiPagination.optional(),
  maxPages: z.number().int().positive().default(50),
  maxItems: z.number().int().positive().default(5000),
  maxResponseMb: z.number().positive().default(10),
  timeoutMs: z.number().int().positive().default(20_000),
  delayMs: z.number().int().min(0).default(200),
  userAgent: z.string().default(DEFAULT_USER_AGENT),
  /**
   * The administrator allows a loopback/private address (a local Strapi on localhost:1337) for this
   * url's origin. Link-local (cloud metadata) stays blocked. See docs/SECURITY.md.
   */
  allowPrivateNetworks: z.boolean().default(false),
  sourceType: sourceType.optional(),
  language: z.string().optional(),
});

export const sourceConfigSchema = z.discriminatedUnion('type', [
  htmlDirSource,
  crawlerSource,
  filesSource,
  sqlSource,
  jsonApiSource,
]);

const htmlConfigSchema = z.object({
  contentSelectors: z.array(z.string()).default(['main', 'article', 'body']),
  titleSelectors: z.array(z.string()).default(['h1', "meta[property='og:title']", 'title']),
  titleStripPatterns: z.array(z.string()).default([]),
  removeSelectors: z.array(z.string()).default([]),
  /**
   * Person cards (name, role, degree, contacts in separate elements). Each is rendered as one line,
   * "Ім'я — посада; ступінь; пошта": spread over separate paragraphs, a name and its role can land
   * in different chunks, and a small model then pairs a role with the wrong person.
   */
  cardSelectors: z.array(z.string()).default([]),
});

const ocrConfigSchema = z.object({
  /** Read scanned PDFs (no text layer) with OCR. Slow on first run, then cached. */
  enabled: z.boolean().default(false),
  /** Tesseract language packs, downloaded on first use. */
  languages: z.string().default('ukr+eng'),
  maxPages: z.number().int().positive().default(20),
  scale: z.number().min(1).max(4).default(2),
  cacheDir: z.string().default('./.cache/ocr'),
});

export const documentsConfigSchema = z.object({
  /** Index PDF files linked from indexed pages. */
  followLinks: z.boolean().default(true),
  /** Hosts linked PDFs may be downloaded from ("*.example.com" matches subdomains). Same-site links are always allowed. */
  allowedHosts: z.array(z.string()).default([]),
  maxFileMb: z.number().positive().default(25),
  maxPages: z.number().int().positive().default(150),
  /**
   * Per-document page limits, matched as a regex against the PDF URL. The global limit keeps one
   * huge file from flooding the index; a collection of regulations whose later pages are asked
   * about needs more than that, and only that file should get it.
   */
  maxPagesByUrl: z.array(z.object({ pattern: z.string(), maxPages: z.number().int().positive() })).default([]),
  cacheDir: z.string().default('./.cache/documents'),
  cacheMaxAgeHours: z.number().min(0).default(24),
  delayMs: z.number().int().min(0).default(200),
  timeoutMs: z.number().int().positive().default(30_000),
  userAgent: z.string().default(DEFAULT_USER_AGENT),
  ocr: ocrConfigSchema.default(ocrConfigSchema.parse({})),
  /**
   * Regex for this institute's section heading in university-wide price tables. When set, a price
   * document keeps only its preamble and that section: the other faculties' rows are out of scope
   * and a small model quotes them as soon as they are in its context.
   */
  ownSection: z.string().optional(),
});

export const knowledgeConfigSchema = z.object({
  defaultLanguage: z.string().default('uk'),
  minContentChars: z.number().int().min(0).default(80),
  sources: z.array(sourceConfigSchema).min(1),
  html: htmlConfigSchema.default({
    contentSelectors: ['main', 'article', 'body'],
    titleSelectors: ['h1', "meta[property='og:title']", 'title'],
    titleStripPatterns: [],
    removeSelectors: [],
    cardSelectors: [],
  }),
  documents: documentsConfigSchema.default(documentsConfigSchema.parse({})),
  /** Regexes matched against the site-relative URL path. */
  exclude: z.array(z.string()).default([]),
  sourceTypes: z.array(z.object({ pattern: z.string(), type: sourceType })).default([]),
  /**
   * Regexes for pages that are only worth pointing to, treated like navigation pages: kept for
   * "де подивитися…", ranked last otherwise. The dormitory lists are hundreds of students' names:
   * "хто такий Рябий" got a student's room number instead of the lecturer of that name.
   */
  hubPages: z.array(z.string()).default([]),
  /**
   * Regexes matched against a chunk's section heading, overriding the document's type for that
   * chunk. A council page keeps its members (type "teacher") and its minutes from years ago on one
   * page; the minutes must not answer "who is the secretary" ahead of the current members.
   */
  sectionTypes: z.array(z.object({ pattern: z.string(), type: sourceType })).default([]),
  defaultSourceType: sourceType.default('page'),
});

export type SourceConfig = z.infer<typeof sourceConfigSchema>;
export type HtmlConfig = z.infer<typeof htmlConfigSchema>;
export type DocumentsConfig = z.infer<typeof documentsConfigSchema>;
export type KnowledgeConfig = z.infer<typeof knowledgeConfigSchema>;

/**
 * What the loaders need: the knowledge config plus the storage folder of manual records. The folder
 * is not a knowledge setting; it comes from StorageConfig (MANUAL_DIR) and is required here, so a
 * loader cannot skip the manual records by forgetting it.
 */
export type IndexingConfig = KnowledgeConfig & { manualDir: string };

export function loadKnowledgeConfig(path: string): KnowledgeConfig {
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Cannot read knowledge config ${file}: ${(e as Error).message}`);
  }
  const parsed = knowledgeConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid knowledge config ${file}:\n${issues}`);
  }
  // Storage paths moved out of this file into MANUAL_DIR and QUARANTINE_DIR. Zod strips
  // unknown keys, so an older config would keep them and be ignored without a word, pointing
  // the panel and the index at different folders for anyone who had set them.
  const moved = ['manualDir', 'quarantineDir'].filter(
    (key) => typeof raw === 'object' && raw !== null && key in raw,
  );
  if (moved.length) {
    console.warn(
      `${file}: ${moved.join(' and ')} no longer belong in the knowledge config and are ignored. ` +
        'Set MANUAL_DIR and QUARANTINE_DIR in the environment instead.',
    );
  }
  return parsed.data;
}
