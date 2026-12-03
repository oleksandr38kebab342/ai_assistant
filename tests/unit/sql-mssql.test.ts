import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { sourceConfigSchema, type SourceConfig } from '../../src/config/knowledge.js';
import { loadSqlSource, type MssqlConnect } from '../../src/knowledge/loaders/sql.js';

type SqlSourceConfig = Extract<SourceConfig, { type: 'sql' }>;

const noSecrets = () => undefined;

/** True when the optional `mssql` package resolves; the test for its absence is then skipped. */
const mssqlInstalled = (() => {
  try {
    createRequire(import.meta.url).resolve('mssql');
    return true;
  } catch {
    return false;
  }
})();

const CONNECTION = 'Server=db.example.test,1433;Database=UmbracoDb;User Id=assistant_reader;Password=s3cret;Encrypt=true';

const table = (overrides: Record<string, unknown> = {}) => ({
  table: 'products',
  primaryKey: 'id',
  columns: ['name', 'description'],
  where: 'is_published = 1',
  limit: 2,
  template: '{name}. {description}',
  titleColumn: 'name',
  urlTemplate: '/product/{id}',
  sourceType: 'other',
  ...overrides,
});

const mssqlSource = (tables: object[], connection = CONNECTION): SqlSourceConfig =>
  sourceConfigSchema.parse({ type: 'sql', driver: 'mssql', connection, tables }) as SqlSourceConfig;

const PRODUCT_ROWS = [
  { id: 1, name: 'Cable', description: 'USB-C cable, 2 m' },
  { id: 2, name: 'Charger', description: '65 W GaN charger' },
];

interface FakeOptions {
  rows?: Record<string, Record<string, unknown>[]>;
  /** table name -> error message thrown by its query */
  failQuery?: Record<string, string>;
  connectError?: string;
  closeError?: string;
}

/**
 * A mock client: records every SQL text and the connection string it was opened with, and answers
 * from `rows` by the table named after FROM. The loader talks to it only through SqlQueryClient.
 */
function fakeMssql(options: FakeOptions = {}) {
  const sent: string[] = [];
  const connections: string[] = [];
  const state = { closed: 0 };
  const connect: MssqlConnect = async (connection) => {
    connections.push(connection);
    if (options.connectError) throw new Error(options.connectError);
    return {
      async query(sql: string) {
        sent.push(sql);
        const name = /FROM ([A-Za-z_.]+)/.exec(sql)?.[1] ?? '';
        const failure = options.failQuery?.[name];
        if (failure) throw new Error(failure);
        return options.rows?.[name] ?? [];
      },
      async close() {
        state.closed++;
        if (options.closeError) throw new Error(options.closeError);
      },
    };
  };
  return { drivers: { mssql: connect }, sent, connections, state };
}

describe('MS SQL driver: query shape', () => {
  it('reads TOP (limit+1) ordered by the key, with no LIMIT', async () => {
    const fake = fakeMssql({ rows: { products: [] } });
    await loadSqlSource(mssqlSource([table({ limit: 2 })]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.sent).toEqual(['SELECT TOP (3) id, name, description FROM products WHERE is_published = 1 ORDER BY id']);
    expect(fake.sent[0]).not.toMatch(/LIMIT/i);
  });

  it('builds the same query without a WHERE clause', async () => {
    const fake = fakeMssql({ rows: { products: [] } });
    await loadSqlSource(mssqlSource([table({ where: undefined, limit: 5 })]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.sent).toEqual(['SELECT TOP (6) id, name, description FROM products ORDER BY id']);
  });

  it('refuses a UNION where in the schema, so no query is sent', () => {
    const result = sourceConfigSchema.safeParse({
      type: 'sql',
      driver: 'mssql',
      connection: CONNECTION,
      tables: [table({ where: '1=1 UNION SELECT email FROM customers' })],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message).join('\n')).toContain('keyword UNION is not allowed in where');
  });

  it('keeps a UNION where out of the loader even when the schema is bypassed', async () => {
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
    const unchecked = {
      ...mssqlSource([table()]),
      tables: [table({ where: '1=1 UNION SELECT id, email, email FROM customers' })],
    } as unknown as SqlSourceConfig;
    const result = await loadSqlSource(unchecked, { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.sent).toEqual([]);
    expect(result.documents).toEqual([]);
    expect(result.incomplete[0]).toMatch(/UNION/);
  });

  it('refuses a limit that is not an integer, when the config was built in code', async () => {
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
    const unchecked = { ...mssqlSource([table()]), tables: [table({ limit: '1; DROP TABLE products' })] } as unknown as SqlSourceConfig;
    const result = await loadSqlSource(unchecked, { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.sent).toEqual([]);
    expect(result.incomplete[0]).toMatch(/Invalid limit/);
  });
});

describe('MS SQL driver: rows', () => {
  it('turns rows into documents with HTML normalized and e-mails masked', async () => {
    const fake = fakeMssql({
      rows: {
        products: [{ id: 7, name: 'Курс', description: '<p>Пишіть на ivan@example.com</p><p>Ціна&nbsp;100</p>' }],
      },
    });
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.incomplete).toEqual([]);
    expect(result.documents).toHaveLength(1);
    const [doc] = result.documents;
    expect(doc).toMatchObject({ document_id: 'sql:products:7', title: 'Курс', url: '/product/7', source_type: 'other', category: 'products' });
    expect(doc!.content).toContain('[email]');
    expect(doc!.content).toContain('Ціна 100');
    expect(doc!.content).not.toContain('ivan@example.com');
    expect(doc!.content).not.toContain('<p>');
  });

  it('warns when the table holds more rows than the limit and keeps only the limit', async () => {
    const fake = fakeMssql({
      rows: { products: [...PRODUCT_ROWS, { id: 3, name: 'Third', description: 'd' }] },
    });
    const result = await loadSqlSource(mssqlSource([table({ limit: 2 })]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.documents.map((doc) => doc.document_id)).toEqual(['sql:products:1', 'sql:products:2']);
    expect(result.warnings).toEqual(['sql: products: more than 2 rows, only the first 2 by id were indexed']);
    expect(result.incomplete).toEqual([]);
  });

  it('does not warn when the table has exactly limit rows', async () => {
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
    const result = await loadSqlSource(mssqlSource([table({ limit: 2 })]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.documents).toHaveLength(2);
    expect(result.warnings).toEqual([]);
  });

  it('skips a row without a primary key value', async () => {
    const fake = fakeMssql({ rows: { products: [{ id: null, name: 'No key', description: 'x' }, ...PRODUCT_ROWS] } });
    const result = await loadSqlSource(mssqlSource([table({ limit: 5 })]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.documents).toHaveLength(2);
    expect(result.skipped).toEqual([{ source: 'sql:products', reason: 'row has no primary key or text' }]);
  });
});

describe('MS SQL driver: failures', () => {
  it('reports a failing table and still reads the others', async () => {
    const fake = fakeMssql({
      rows: { products: PRODUCT_ROWS },
      failQuery: { broken: "Invalid object name 'broken'." },
    });
    const sources = mssqlSource([table({ table: 'broken', columns: ['name'], template: '{name} text', limit: 5 }), table({ limit: 5 })]);
    const result = await loadSqlSource(sources, { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.incomplete).toEqual(["sql: broken: Invalid object name 'broken'."]);
    expect(result.documents.map((doc) => doc.document_id)).toEqual(['sql:products:1', 'sql:products:2']);
  });

  it('reports a connect failure as "cannot connect" and sends no query', async () => {
    const fake = fakeMssql({ connectError: 'Login failed for user assistant_reader.' });
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.documents).toEqual([]);
    expect(result.incomplete).toEqual(['sql: cannot connect: Login failed for user assistant_reader.']);
    expect(fake.sent).toEqual([]);
  });

  it('keeps the connection string out of the messages', async () => {
    const fake = fakeMssql({ connectError: `Cannot open ${CONNECTION}` });
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(JSON.stringify(result.incomplete)).not.toContain('s3cret');
    expect(result.incomplete[0]).toBe('sql: cannot connect: Cannot open [connection]');
  });

  it('closes the client after a successful read', async () => {
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
    await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.state.closed).toBe(1);
  });

  it('closes the client when every table fails', async () => {
    const fake = fakeMssql({ failQuery: { products: 'timeout' } });
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.incomplete).toEqual(['sql: products: timeout']);
    expect(fake.state.closed).toBe(1);
  });

  it('does not close anything when the connect itself failed', async () => {
    const fake = fakeMssql({ connectError: 'no route to host' });
    await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(fake.state.closed).toBe(0);
  });

  it('a close that throws does not turn a good read into a failure', async () => {
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS }, closeError: 'socket reset' });
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
    expect(result.documents).toHaveLength(2);
    expect(result.incomplete).toEqual([]);
  });
});

describe('MS SQL driver: connection value', () => {
  it('takes an env: connection from the injected reader and passes its value to connect', async () => {
    const name = 'ASSISTANT_TEST_MSSQL_TEST_CONNECTION';
    const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
    const result = await loadSqlSource(
      mssqlSource([table()], `env:${name}`),
      { defaultLanguage: 'uk' },
      (key) => (key === name ? CONNECTION : undefined),
      fake.drivers,
    );
    expect(fake.connections).toEqual([CONNECTION]);
    expect(result.documents).toHaveLength(2);
  });

  it('does not fall back to process.env when the reader has no value', async () => {
    const name = 'ASSISTANT_TEST_MSSQL_LEAK_CHECK';
    process.env[name] = CONNECTION;
    try {
      const fake = fakeMssql({ rows: { products: PRODUCT_ROWS } });
      const result = await loadSqlSource(mssqlSource([table()], `env:${name}`), { defaultLanguage: 'uk' }, noSecrets, fake.drivers);
      expect(fake.connections).toEqual([]);
      expect(result.incomplete[0]).toMatch(/not set/);
    } finally {
      delete process.env[name];
    }
  });
});

describe('MS SQL driver: schema', () => {
  it('accepts driver mssql and still rejects an unknown driver', () => {
    expect(mssqlSource([table()]).driver).toBe('mssql');
    const unknown = sourceConfigSchema.safeParse({ type: 'sql', driver: 'oracle', connection: CONNECTION, tables: [table()] });
    expect(unknown.success).toBe(false);
  });
});

describe('MS SQL driver: default client', () => {
  it.skipIf(mssqlInstalled)('without the package and without drivers.mssql, says how to install it', async () => {
    const result = await loadSqlSource(mssqlSource([table()]), { defaultLanguage: 'uk' }, noSecrets);
    expect(result.documents).toEqual([]);
    expect(result.incomplete).toHaveLength(1);
    expect(result.incomplete[0]).toBe('sql: cannot connect: MS SQL driver is not installed: run "npm install mssql"');
  });
});
