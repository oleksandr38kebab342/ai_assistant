import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isSensitiveColumn,
  sourceConfigSchema,
  validateWhere,
  type SourceConfig,
} from '../../src/config/knowledge.js';
import { loadSqlSource, normalizeCell } from '../../src/knowledge/loaders/sql.js';

type SqlSourceConfig = Extract<SourceConfig, { type: 'sql' }>;

const noSecrets = () => undefined;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SHOP_SQL = `
  CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, description TEXT, price REAL, currency TEXT, category TEXT, is_published INTEGER);
  INSERT INTO products VALUES (1, 'Cable', 'USB-C cable, 2 m', 5.5, 'EUR', 'Accessories', 1);
  INSERT INTO products VALUES (2, 'Charger', '65 W GaN charger', 29, 'EUR', 'Power', 1);
  INSERT INTO products VALUES (3, 'Hidden', 'Not published', 1, 'EUR', 'Other', 0);
`;

const CUSTOMERS_SQL = `
  CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT);
  INSERT INTO customers VALUES (1, 'buyer@example.com');
`;

function makeFile(sql: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sql-source-'));
  dirs.push(dir);
  const file = join(dir, 'shop.db');
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
  return file;
}

function makeDb(): string {
  return makeFile(SHOP_SQL);
}

/** A table that passes the schema; overrides are merged in before parsing. */
const table = (overrides: Record<string, unknown> = {}) => ({
  table: 'products',
  primaryKey: 'id',
  columns: ['name', 'description', 'price', 'currency', 'category'],
  where: 'is_published = 1',
  limit: 100,
  template: 'Товар: {name}. Категорія: {category}. Ціна: {price} {currency}. {description}',
  titleColumn: 'name',
  urlTemplate: '/product/{id}',
  sourceType: 'other',
  ...overrides,
});

/** A parsed SQLite source over `file`, as the server gets it from knowledge.config.json. */
const source = (file: string, tableOverrides: Record<string, unknown> = {}, tables?: object[]): SqlSourceConfig =>
  sourceConfigSchema.parse({
    type: 'sql',
    driver: 'sqlite',
    connection: file,
    tables: tables ?? [table(tableOverrides)],
  }) as SqlSourceConfig;

const messages = (result: ReturnType<typeof sourceConfigSchema.safeParse>): string =>
  result.error?.issues.map((issue) => issue.message).join('\n') ?? '';

describe('sql source', () => {
  it('turns whitelisted rows into documents', async () => {
    const file = makeDb();
    const result = await loadSqlSource(source(file), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.incomplete).toEqual([]);
    expect(result.documents).toHaveLength(2);
    const [cable] = result.documents;
    expect(cable).toMatchObject({
      document_id: 'sql:products:1',
      title: 'Cable',
      url: '/product/1',
      source_type: 'other',
      language: 'uk',
      category: 'products',
    });
    expect(cable!.content).toContain('USB-C cable');
    expect(cable!.content).toContain('5.5 EUR');
  });

  it('reports an unreadable database instead of silently returning nothing', async () => {
    const result = await loadSqlSource(source(join(tmpdir(), 'missing-shop.db')), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents).toEqual([]);
    expect(result.incomplete[0]).toMatch(/cannot open/);
  });

  it('reports a missing env: connection instead of throwing', async () => {
    const result = await loadSqlSource({ ...source('x.db'), connection: 'env:ASSISTANT_TEST_NO_SUCH_DB' }, { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents).toEqual([]);
    expect(result.incomplete[0]).toMatch(/not set/);
  });

  it('accepts mysql in the schema and reports a missing env connection', async () => {
    const defined = sourceConfigSchema.parse({ ...source('x'), driver: 'mysql', connection: 'env:ASSISTANT_TEST_NO_SUCH_MYSQL' }) as SqlSourceConfig;
    expect(defined.driver).toBe('mysql');
    const result = await loadSqlSource(defined, { defaultLanguage: 'uk' }, noSecrets);
    expect(result.incomplete[0]).toMatch(/not set/);
  });

  it('rejects unsafe identifiers and WHERE clauses at config level', () => {
    expect(() => sourceConfigSchema.parse({ ...source('x.db'), tables: [{ ...source('x.db').tables[0]!, table: 'products; DROP TABLE x' }] })).toThrow();
    expect(() => sourceConfigSchema.parse({ ...source('x.db'), tables: [{ ...source('x.db').tables[0]!, where: '1=1 --' }] })).toThrow();
    expect(() => sourceConfigSchema.parse({ ...source('x.db'), tables: [{ ...source('x.db').tables[0]!, columns: ['name', 'price; DROP'] }] })).toThrow();
  });
});

describe('sql source secrets (step 2.5: the loader does not read process.env)', () => {
  it('takes an env: connection from the injected reader', async () => {
    const file = makeDb();
    const name = 'ASSISTANT_TEST_INJECTED_DB_URL';
    expect(process.env[name]).toBeUndefined();
    const result = await loadSqlSource({ ...source(file), connection: `env:${name}` }, { defaultLanguage: 'uk' }, (key) =>
      key === name ? file : undefined,
    );
    expect(result.incomplete).toEqual([]);
    expect(result.documents).toHaveLength(2);
  });

  it('does not fall back to process.env when the reader has no value for the name', async () => {
    const file = makeDb();
    const name = 'ASSISTANT_TEST_LEAK_CHECK_DB';
    process.env[name] = file;
    try {
      const result = await loadSqlSource({ ...source(file), connection: `env:${name}` }, { defaultLanguage: 'uk' }, () => undefined);
      expect(result.documents).toEqual([]);
      expect(result.incomplete[0]).toMatch(/not set/);
    } finally {
      delete process.env[name];
    }
  });
});

describe('column allowlist (A)', () => {
  it('rejects a template placeholder that is not in columns, naming the column', () => {
    const result = sourceConfigSchema.safeParse({ type: 'sql', connection: 'x.db', tables: [table({ template: 'Пошта: {email}' })] });
    expect(result.success).toBe(false);
    expect(messages(result)).toMatch(/template uses column "email", which is not in columns/);
  });

  it('rejects a urlTemplate placeholder that is not in columns', () => {
    const result = sourceConfigSchema.safeParse({ type: 'sql', connection: 'x.db', tables: [table({ urlTemplate: '/u/{secret_code}' })] });
    expect(result.success).toBe(false);
    expect(messages(result)).toMatch(/"secret_code"/);
  });

  it('rejects a titleColumn that is not in columns', () => {
    const result = sourceConfigSchema.safeParse({ type: 'sql', connection: 'x.db', tables: [table({ titleColumn: 'vendor' })] });
    expect(result.success).toBe(false);
    expect(messages(result)).toMatch(/titleColumn "vendor" is not in columns/);
  });

  it('accepts placeholders for the primary key and updatedAt', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ template: 'Товар {id} від {updated_at}: {name}', updatedAt: 'updated_at' })],
    });
    expect(result.success).toBe(true);
  });
});

describe('sensitive column denylist (A)', () => {
  it.each([
    ['title', false],
    ['hotel_name', false],
    ['automobile', false],
    ['body', false],
    ['content', false],
    ['name', false],
    ['description', false],
    ['price', false],
    ['phone_number', true],
    ['userEmail', true],
    ['email', true],
    ['e_mail', true],
    ['password_hash', true],
    ['tel', true],
    ['mobile', true],
    ['api_key', true],
    ['apikey', true],
    ['card_number', true],
    ['dob', true],
    ['tax_id', true],
    ['passportNo', true],
    ['street_address', true],
    ['iban', true],
    ['secret', true],
    ['token', true],
  ])('isSensitiveColumn(%s) is %s', (name, expected) => {
    expect(isSensitiveColumn(name)).toBe(expected);
  });

  it('rejects a sensitive column in columns unless it is in allowSensitiveColumns', () => {
    const columns = ['name', 'email'];
    const refused = sourceConfigSchema.safeParse({ type: 'sql', connection: 'x.db', tables: [table({ columns, template: '{name} {email}', titleColumn: 'name' })] });
    expect(refused.success).toBe(false);
    expect(messages(refused)).toContain('column "email" looks like personal data; list it in allowSensitiveColumns to index it');

    const allowed = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ columns, template: '{name} {email}', titleColumn: 'name', allowSensitiveColumns: ['email'] })],
    });
    expect(allowed.success).toBe(true);
  });

  it('rejects a sensitive titleColumn unless it is allowed', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ columns: ['phone_number', 'name'], template: '{name}', titleColumn: 'phone_number' })],
    });
    expect(result.success).toBe(false);
    expect(messages(result)).toContain('column "phone_number" looks like personal data');
  });

  // The key goes into the document id and the sql:// URL that the chat shows as a source.
  it('rejects a sensitive primaryKey unless it is allowed', () => {
    const base = { columns: ['name'], template: '{name}', titleColumn: 'name', primaryKey: 'email', urlTemplate: undefined };
    const refused = sourceConfigSchema.safeParse({ type: 'sql', connection: 'x.db', tables: [table(base)] });
    expect(refused.success).toBe(false);
    expect(messages(refused)).toContain('column "email" looks like personal data');
    const allowed = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ ...base, allowSensitiveColumns: ['email'] })],
    });
    expect(allowed.success).toBe(true);
  });

  it.each(['tax_rate', 'hashtag'])('does not flag %s', (name) => {
    expect(isSensitiveColumn(name)).toBe(false);
  });

  it('keeps text between a lone < and > that is not a tag', () => {
    expect(normalizeCell('a<b, c>d &amp; e')).toBe('a<b, c>d & e');
  });

  it('does not flag names that only contain a short word as a substring', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ columns: ['title', 'hotel_name', 'content'], template: '{title} {hotel_name} {content}', titleColumn: 'title' })],
    });
    expect(result.success).toBe(true);
  });
});

describe('WHERE validation (B)', () => {
  it.each([
    ['published = 1 AND status = \'live\'', true],
    ["status = 'select'", true],
    ["name = 'O''Brien'", true],
    ["status = 'a;b'", false],
    ['price >= 10 AND price <> 20 OR (stock IS NOT NULL AND id IN (1, 2))', true],
    ['title LIKE \'%x%\' AND NOT is_hidden = TRUE', true],
    ['a.b = 1', true],
    ['1=1 UNION SELECT email FROM customers', false],
    ['id IN (SELECT id FROM x)', false],
    ['(SELECT 1) = 1', false],
    ['1=1; DROP TABLE x', false],
    ['a = "b"', false],
    ['x = 1 /* c */', false],
    ['x = 1 -- c', false],
    ['x = 1 # c', false],
    ['x = `y`', false],
    ['x = 1 AND (y = 2', false],
    ['x = 1)', false],
    ["name = 'unclosed", false],
    ['select = 1', false],
    ['t.from = 1', false],
    ['LOWER(name) = 1', false],
    ['x = -1', false],
    ['x = 1\\', false],
    ['x = 1e1UNION SELECT 1', false],
    ['x = 1UNION SELECT 1', false],
    ['x = 1.5.5', false],
    ['x = 1.5 AND y = 2', true],
    ['', false],
  ])('validateWhere(%j) -> %s', (where, ok) => {
    const error = validateWhere(where);
    if (ok) expect(error).toBeUndefined();
    else expect(error).toEqual(expect.any(String));
  });

  it('refuses a UNION where in the schema, so the query is never built', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ where: '1=1 UNION SELECT email FROM customers' })],
    });
    expect(result.success).toBe(false);
    expect(messages(result)).toContain('keyword UNION is not allowed in where');
  });

  it('accepts a simple where in the schema', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: 'x.db',
      tables: [table({ where: "published = 1 AND status = 'live'" })],
    });
    expect(result.success).toBe(true);
  });

  it('keeps a UNION where out of the loader even when the schema is bypassed', async () => {
    const file = makeFile(SHOP_SQL + CUSTOMERS_SQL);
    // A config built in code, without zod: the loader's own check has to refuse it.
    const unchecked = {
      type: 'sql',
      enabled: true,
      driver: 'sqlite',
      connection: file,
      tables: [table({ where: '1=1 UNION SELECT id, email, email, 0, 0, 0 FROM customers' })],
    } as unknown as SqlSourceConfig;
    const result = await loadSqlSource(unchecked, { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents).toEqual([]);
    expect(result.incomplete[0]).toMatch(/UNION/);
    expect(JSON.stringify(result)).not.toContain('buyer@example.com');
  });
});

describe('determinism and truncation (C)', () => {
  const UNORDERED_SQL = `
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, description TEXT, price REAL, currency TEXT, category TEXT, is_published INTEGER);
    INSERT INTO products VALUES (3, 'Third', 'd3', 3, 'EUR', 'c', 1);
    INSERT INTO products VALUES (1, 'First', 'd1', 1, 'EUR', 'c', 1);
    INSERT INTO products VALUES (2, 'Second', 'd2', 2, 'EUR', 'c', 1);
  `;

  it('keeps the first rows by primary key and warns that the rest were cut', async () => {
    const file = makeFile(UNORDERED_SQL);
    const result = await loadSqlSource(source(file, { limit: 2 }), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents.map((doc) => doc.document_id)).toEqual(['sql:products:1', 'sql:products:2']);
    expect(result.warnings).toEqual(['sql: products: more than 2 rows, only the first 2 by id were indexed']);
    expect(result.incomplete).toEqual([]);
  });

  it('does not warn when the table has exactly limit rows', async () => {
    const file = makeFile(UNORDERED_SQL);
    const result = await loadSqlSource(source(file, { limit: 3 }), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents).toHaveLength(3);
    expect(result.warnings).toEqual([]);
  });
});

describe('HTML normalization (D)', () => {
  it('turns a CMS HTML cell into plain text with line breaks', () => {
    expect(normalizeCell('<p>Ціна&nbsp;<b>100</b> грн</p><p>Друга</p>')).toBe('Ціна 100 грн\nДруга');
  });

  it('decodes entities once, so a double-escaped value stays text', () => {
    expect(normalizeCell('Tom &amp; Jerry &lt;3 &#39;x&#39; &#x41;')).toBe("Tom & Jerry <3 'x' A");
    expect(normalizeCell('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('drops script and style content and comments', () => {
    expect(normalizeCell('<script>alert(1)</script><style>p{}</style>Текст<!-- x -->')).toBe('Текст');
  });

  it('leaves plain text alone and handles null and numbers', () => {
    expect(normalizeCell('A < B and C > D')).toBe('A < B and C > D');
    expect(normalizeCell(null)).toBe('');
    expect(normalizeCell(5.5)).toBe('5.5');
  });

  it('indexes the normalized text and a title without markup', async () => {
    const file = makeFile(`
      CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT, body TEXT, is_published INTEGER);
      INSERT INTO pages VALUES (1, '<b>Курс &amp; ціна</b>', '<h2>Умови</h2><p>Вступ&nbsp;до <b>курсу</b></p>', 1);
    `);
    const result = await loadSqlSource(
      source(file, { table: 'pages', columns: ['title', 'body'], template: '{title}. {body}', titleColumn: 'title', urlTemplate: undefined, where: 'is_published = 1' }),
      { defaultLanguage: 'uk' },
      noSecrets,
    );
    expect(result.incomplete).toEqual([]);
    const [page] = result.documents;
    expect(page!.title).toBe('Курс & ціна');
    expect(page!.content).toBe('Курс & ціна. Умови\nВступ до курсу');
  });

  it('takes the title from the first line of the text when there is no titleColumn, and warns once', async () => {
    const file = makeFile(`
      CREATE TABLE pages (id INTEGER PRIMARY KEY, body TEXT);
      INSERT INTO pages VALUES (1, '<h2>Умови вступу</h2><p>Текст</p>');
      INSERT INTO pages VALUES (2, '<p>Друга сторінка</p>');
    `);
    const { titleColumn: _ignored, ...withoutTitle } = table({ table: 'pages', columns: ['body'], template: '{body}', where: undefined, urlTemplate: undefined });
    const result = await loadSqlSource(source(file, {}, [withoutTitle]), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents.map((doc) => doc.title)).toEqual(['Умови вступу', 'Друга сторінка']);
    expect(result.warnings).toEqual(['sql: pages: no titleColumn, titles are taken from the first line of the text']);
  });
});

describe('PII masking (A)', () => {
  const PAGES_SQL = `
    CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT, body TEXT, contact_email TEXT, is_published INTEGER);
    INSERT INTO pages VALUES (1, 'Контакт ivan@example.com', 'Пишіть на ivan@example.com або +380 67 123 45 67.', 'ivan@example.com', 1);
  `;

  it('masks e-mail addresses and phone numbers in the text and title by default', async () => {
    const file = makeFile(PAGES_SQL);
    const result = await loadSqlSource(
      source(file, { table: 'pages', columns: ['title', 'body'], template: '{body}', titleColumn: 'title', urlTemplate: undefined, where: undefined }),
      { defaultLanguage: 'uk' },
      noSecrets,
    );
    const [page] = result.documents;
    expect(page!.content).toContain('[email]');
    expect(page!.content).toContain('[phone]');
    expect(page!.content).not.toContain('ivan@example.com');
    expect(page!.title).toBe('Контакт [email]');
  });

  it('keeps the values when maskPii is off', async () => {
    const file = makeFile(PAGES_SQL);
    const result = await loadSqlSource(
      source(file, { table: 'pages', columns: ['body'], template: '{body}', titleColumn: undefined, urlTemplate: undefined, where: undefined, maskPii: false }),
      { defaultLanguage: 'uk' },
      noSecrets,
    );
    expect(result.documents[0]!.content).toContain('ivan@example.com');
  });

  it('indexes a sensitive column only when it is listed in allowSensitiveColumns, and still masks its text', async () => {
    const file = makeFile(PAGES_SQL);
    const refused = sourceConfigSchema.safeParse({
      type: 'sql',
      connection: file,
      tables: [table({ table: 'pages', columns: ['body', 'contact_email'], template: '{contact_email}', titleColumn: undefined, where: undefined, urlTemplate: undefined })],
    });
    expect(refused.success).toBe(false);

    const allowed = source(file, {
      table: 'pages',
      columns: ['body', 'contact_email'],
      template: '{body} Контакт: {contact_email}',
      titleColumn: undefined,
      urlTemplate: undefined,
      where: undefined,
      allowSensitiveColumns: ['contact_email'],
    });
    const result = await loadSqlSource(allowed, { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents[0]!.content).toContain('Контакт: [email]');
    expect(result.documents[0]!.content).not.toContain('ivan@example.com');
  });
});
