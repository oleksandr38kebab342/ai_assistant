import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateWhere, type KnowledgeConfig } from '../../config/knowledge.js';
import type { SecretReader } from '../../config/secrets.js';
import { UrlClassifier } from '../classifier.js';
import { maskPii } from '../../security/content.js';
import { itemOrigin, runPipeline, type RawEvent, type RawItem } from '../pipeline.js';
import type { LoadResult } from '../types.js';
import type { LoaderContext } from './common.js';

type SqlSource = Extract<KnowledgeConfig['sources'][number], { type: 'sql' }>;
type SqlTable = SqlSource['tables'][number];

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(value: string, what: string): string {
  if (!IDENT.test(value)) throw new Error(`Invalid ${what} "${value}"`);
  return value;
}

function tableRef(table: string): string {
  return table
    .split('.')
    .map((part) => assertIdentifier(part, 'table'))
    .join('.');
}

function connectionValue(raw: string, secrets: SecretReader): string {
  if (!raw.startsWith('env:')) return raw;
  const name = raw.slice(4);
  const value = secrets(name);
  if (!value) throw new Error(`Environment variable ${name} is not set`);
  return value;
}

const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['ndash', '–'],
  ['mdash', '—'],
  ['hellip', '…'],
  ['laquo', '«'],
  ['raquo', '»'],
  ['copy', '©'],
]);

/** A cell that looks like HTML: a tag or a character reference. Plain text is left as it is. */
const HTML_LIKE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|&(?:[A-Za-z][A-Za-z0-9]*|#\d+|#[Xx][0-9A-Fa-f]+);/;
/** Tags that end a block become a line break; every other tag becomes a space. */
const BLOCK_BREAK = /<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|ul|ol|table|blockquote|section|article)\s*>/gi;

/** The text of one entity reference (without & and ;), or undefined to leave it as written. */
function decodeReference(ref: string): string | undefined {
  if (ref.startsWith('#')) {
    const hex = ref[1] === 'x' || ref[1] === 'X';
    const code = Number.parseInt(hex ? ref.slice(2) : ref.slice(1), hex ? 16 : 10);
    const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : undefined;
  }
  return NAMED_ENTITIES.get(ref.toLowerCase());
}

/**
 * Turns one cell into plain text. A CMS column often holds HTML (<p>, <b>, &nbsp;); indexed as it
 * is, the markup goes into the embeddings and the model's context, and a title made of it shows as
 * markup. Tags are dropped after line breaks are placed, entities are decoded once (so "&amp;lt;"
 * becomes "&lt;", not "<"), and whitespace is collapsed per line.
 */
export function normalizeCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!HTML_LIKE.test(text)) return text;
  const stripped = text
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(BLOCK_BREAK, '\n')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, ' ');
  const decoded = stripped.replace(/&(#[Xx][0-9A-Fa-f]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (match, ref: string) => decodeReference(ref) ?? match);
  const lines: string[] = [];
  for (const raw of decoded.split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line === '' && (lines.length === 0 || lines[lines.length - 1] === '')) continue;
    lines.push(line);
  }
  return lines.join('\n').trim();
}

/** {column} placeholders; a missing or empty cell renders as an empty string. */
function render(template: string, cell: (column: string) => string): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, column: string) => cell(column));
}

/** One table row as the pipeline's input: a record, or undefined when the row has no key or no text. */
function rowItem(table: SqlTable, row: Record<string, unknown>): RawItem | undefined {
  const id = row[table.primaryKey];
  if (id === null || id === undefined || String(id) === '') return undefined;
  const mask = (text: string): string => (table.maskPii === false ? text : maskPii(text));
  // Only the columns the query selected are in the row; the schema allowlist keeps the template to them.
  const cells: Record<string, string> = {};
  for (const [column, value] of Object.entries(row)) cells[column] = normalizeCell(value);
  const cell = (column: string): string => (Object.hasOwn(cells, column) ? cells[column]! : '');
  const content = mask(render(table.template, cell)).trim();
  if (!content) return undefined;
  const fromColumn = table.titleColumn ? mask(cell(table.titleColumn)).replace(/\s+/g, ' ').trim() : '';
  const firstLine = content.split('\n')[0]!.trim();
  const title = fromColumn || Array.from(firstLine).slice(0, 120).join('');
  const url = table.urlTemplate ? render(table.urlTemplate, cell).trim() : `sql://${table.table}/${String(id)}`;
  return {
    kind: 'item',
    origin: itemOrigin('sql', table.table),
    body: { kind: 'record', title, content },
    url,
    documentId: `sql:${table.table}:${String(id)}`,
    sourceType: table.sourceType,
    language: table.language,
    category: table.table,
    updatedAt: table.updatedAt ? String(row[table.updatedAt] ?? '') || undefined : undefined,
  };
}

/** SQL Server has no LIMIT; it takes the row count as TOP (n) in front of the column list. */
type SqlDialect = 'standard' | 'mssql';

function selectFor(table: SqlTable, dialect: SqlDialect = 'standard'): string {
  const columns = [table.primaryKey, ...(table.updatedAt ? [table.updatedAt] : []), ...table.columns];
  const unique = [...new Set(columns)].map((column) => assertIdentifier(column, 'column')).join(', ');
  // The schema checks WHERE too; this repeats the check for a SqlSource built in code, which skips zod.
  if (table.where) {
    const error = validateWhere(table.where);
    if (error) throw new Error(error);
  }
  const where = table.where ? ` WHERE ${table.where}` : '';
  const key = assertIdentifier(table.primaryKey, 'primary key');
  // The number is interpolated, so it must be an integer even when the config was built in code.
  if (!Number.isSafeInteger(table.limit) || table.limit < 1) throw new Error(`Invalid limit ${String(table.limit)}`);
  // ORDER BY makes the rows kept by the limit the same on every run. The query asks for one row more
  // than the limit, so the rows can tell that the table was cut.
  const fetch = table.limit + 1;
  if (dialect === 'mssql') {
    return `SELECT TOP (${fetch}) ${unique} FROM ${tableRef(table.table)}${where} ORDER BY ${key}`;
  }
  return `SELECT ${unique} FROM ${tableRef(table.table)}${where} ORDER BY ${key} LIMIT ${fetch}`;
}

/** The events of one table's rows: its warnings, then one item or skip per row. */
function rowEvents(table: SqlTable, rows: Record<string, unknown>[]): RawEvent[] {
  const events: RawEvent[] = [];
  if (!table.titleColumn) {
    events.push({ kind: 'warning', message: `sql: ${table.table}: no titleColumn, titles are taken from the first line of the text` });
  }
  // A cut is what the administrator asked for with `limit`, so it is a warning, not "incomplete":
  // an incomplete source stops the index from pruning, which is not needed here.
  if (rows.length > table.limit) {
    events.push({
      kind: 'warning',
      message: `sql: ${table.table}: more than ${table.limit} rows, only the first ${table.limit} by ${table.primaryKey} were indexed`,
    });
  }
  for (const row of rows.slice(0, table.limit)) {
    events.push(rowItem(table, row) ?? { kind: 'skip', origin: itemOrigin('sql', table.table), reason: 'row has no primary key or text' });
  }
  return events;
}

/** The part of a database client the loader uses. A driver may be a fake in tests. */
export interface SqlQueryClient {
  query(sql: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

/** Opens a client for a connection string (the value after `env:` has been read). */
export type MssqlConnect = (connection: string) => Promise<SqlQueryClient>;

/** Drivers the caller may supply in place of the default ones; only MS SQL needs one today. */
interface SqlDrivers {
  mssql?: MssqlConnect;
}

/** An open client, or the reason it could not be opened, as the source reports it. */
type Opened = { client: SqlQueryClient } | { reason: string };

/** SQLite: a read-only file opened by the built-in driver. */
function openSqlite(connection: string): Opened {
  const file = resolve(connection);
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    return {
      client: {
        async query(sql: string) {
          return db.prepare(sql).all() as Record<string, unknown>[];
        },
        async close() {
          db.close();
        },
      },
    };
  } catch (e) {
    return { reason: `sql: cannot open ${file}: ${(e as Error).message}` };
  }
}

/** MySQL: a connection in a read-only session, with a statement time limit. */
async function openMysql(connection: string): Promise<Opened> {
  let conn: import('mysql2/promise').Connection | undefined;
  try {
    const mysql = await import('mysql2/promise');
    conn = await mysql.createConnection({ uri: connection, connectTimeout: 5000, multipleStatements: false });
    const session = conn;
    await session.query('SET SESSION TRANSACTION READ ONLY');
    await session.query('SET SESSION MAX_EXECUTION_TIME=15000');
    return {
      client: {
        async query(sql: string) {
          const [rows] = await session.query(sql);
          return rows as Record<string, unknown>[];
        },
        async close() {
          await session.end();
        },
      },
    };
  } catch (e) {
    await conn?.end().catch(() => {});
    return { reason: `sql: cannot connect: ${(e as Error).message}` };
  }
}

/** PostgreSQL: a client whose session is read-only. The role should be read-only too. */
async function openPostgres(connection: string): Promise<Opened> {
  let client: import('pg').Client | undefined;
  try {
    const { Client } = await import('pg');
    client = new Client({ connectionString: connection, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
    await client.connect();
    // Belt and braces: the role should already be read-only, this makes the session one too.
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    const session = client;
    return {
      client: {
        async query(sql: string) {
          return (await session.query(sql)).rows as Record<string, unknown>[];
        },
        async close() {
          await session.end();
        },
      },
    };
  } catch (e) {
    await client?.end().catch(() => {});
    return { reason: `sql: cannot connect: ${(e as Error).message}` };
  }
}

/**
 * MS SQL Server. The client comes from `connect`: connectMssql by default, or a fake in tests.
 * The connection string is kept out of the messages, since a driver error may echo it.
 */
async function openMssql(connection: string, connect: MssqlConnect): Promise<Opened> {
  const redact = (text: string): string => (connection ? text.split(connection).join('[connection]') : text);
  try {
    const client = await connect(connection);
    return {
      client: {
        async query(sql: string) {
          try {
            return await client.query(sql);
          } catch (e) {
            throw new Error(redact((e as Error).message));
          }
        },
        close: () => client.close(),
      },
    };
  } catch (e) {
    return { reason: `sql: cannot connect: ${redact((e as Error).message)}` };
  }
}

async function openClient(source: SqlSource, connection: string, drivers: SqlDrivers): Promise<Opened> {
  switch (source.driver) {
    case 'postgres':
      return openPostgres(connection);
    case 'mysql':
      return openMysql(connection);
    case 'mssql':
      return openMssql(connection, drivers.mssql ?? connectMssql);
    default:
      return openSqlite(connection);
  }
}

/**
 * Reads a whitelisted set of tables and turns each row into one document. No arbitrary SQL:
 * identifiers, WHERE and the row template come from the site pack, and the connection is opened
 * read-only. Each driver only opens the client; the tables are read by one loop here. A failing
 * table is reported on its own, and the other tables are still read.
 */
async function* sqlEvents(source: SqlSource, secrets: SecretReader, drivers: SqlDrivers): AsyncGenerator<RawEvent> {
  let connection: string;
  try {
    connection = connectionValue(source.connection, secrets);
  } catch (e) {
    yield { kind: 'incomplete', reason: `sql: ${(e as Error).message}` };
    return;
  }
  const opened = await openClient(source, connection, drivers);
  if ('reason' in opened) {
    yield { kind: 'incomplete', reason: opened.reason };
    return;
  }
  const { client } = opened;
  const dialect: SqlDialect = source.driver === 'mssql' ? 'mssql' : 'standard';
  try {
    for (const table of source.tables) {
      let events: RawEvent[];
      try {
        events = rowEvents(table, await client.query(selectFor(table, dialect)));
      } catch (e) {
        events = [{ kind: 'incomplete', reason: `sql: ${table.table}: ${(e as Error).message}` }];
      }
      yield* events;
    }
  } finally {
    try {
      await client.close();
    } catch {
      // The connection is already gone; nothing else to release.
    }
  }
}

const noSecrets: SecretReader = () => undefined;

/** A SQL source's rows as the pipeline's input. */
export async function* sqlItems(source: SqlSource, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  yield* sqlEvents(source, ctx.secrets ?? noSecrets, {});
}

/**
 * Reads a whitelisted set of tables and turns each row into one document. Which columns and WHERE
 * forms are allowed, and the PII checks, are enforced by the schema in config/knowledge.ts; the
 * loader re-checks only what it builds the SQL from. Drivers: SQLite (built in), PostgreSQL (`pg`),
 * MySQL (`mysql2`), MS SQL Server (`mssql`, see connectMssql, or the `drivers.mssql` given here).
 */
export async function loadSqlSource(
  source: SqlSource,
  config: Pick<KnowledgeConfig, 'defaultLanguage'>,
  secrets: SecretReader,
  drivers: SqlDrivers = {},
): Promise<LoadResult> {
  return runPipeline(sqlEvents(source, secrets, drivers), {
    config: { minContentChars: 0, defaultLanguage: config.defaultLanguage, hubPages: [] },
    classifier: new UrlClassifier([], [], 'page'),
  });
}

/**
 * Default MS SQL client, built on the `mssql` package. The package is not a dependency of this
 * project: it is loaded on first use, and without it the table gets a message that says how to
 * install it. Imported through a variable so that TypeScript does not need its types.
 *
 * Read-only: SQL Server has no read-only session, so each query runs in a transaction that is
 * always rolled back. A query cannot commit anything then. The real guard is the login, which
 * should have SELECT on a VIEW and db_denydatawriter, and never db_datareader (docs/UNIVERSAL.md,
 * section 3).
 *
 * Untested against a live server: the package is not installed here, so this function has been
 * checked only against the mock client in tests/unit/sql-mssql.test.ts.
 */
async function connectMssql(connection: string): Promise<SqlQueryClient> {
  const moduleName = 'mssql';
  const loaded: any = await import(moduleName).catch(() => {
    throw new Error('MS SQL driver is not installed: run "npm install mssql"');
  });
  // A CommonJS package may arrive as the namespace's default export or as the namespace itself.
  const mssql = loaded.default ?? loaded;
  const cfg = mssql.ConnectionPool.parseConnectionString(connection);
  const pool = await new mssql.ConnectionPool({
    ...cfg,
    connectionTimeout: 5000,
    requestTimeout: 15_000,
    options: { ...cfg.options, readOnlyIntent: true, encrypt: cfg.options?.encrypt ?? true },
    pool: { max: 1 },
  }).connect();
  return {
    async query(sql: string) {
      const tx = new mssql.Transaction(pool);
      await tx.begin();
      try {
        const response = await new mssql.Request(tx).query(sql);
        return response.recordset as Record<string, unknown>[];
      } finally {
        await tx.rollback().catch(() => {});
      }
    },
    async close() {
      await pool.close();
    },
  };
}
