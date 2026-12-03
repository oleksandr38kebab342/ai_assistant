import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { documentsConfigSchema, sourceConfigSchema, type IndexingConfig, type SourceConfig } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { crawlerItems } from '../../src/knowledge/loaders/crawler.js';
import { fileItems } from '../../src/knowledge/loaders/files.js';
import { htmlDirItems } from '../../src/knowledge/loaders/html-dir.js';
import { loadDocuments } from '../../src/knowledge/loaders/index.js';
import { manualItems } from '../../src/knowledge/loaders/manual.js';
import { sqlItems } from '../../src/knowledge/loaders/sql.js';
import type { RawEvent, RawItem } from '../../src/knowledge/pipeline.js';
import { crawlerSource, loaderContext, serve } from './support/fixtures.js';

/** Every event a loader yields, in order. */
async function collect(events: AsyncIterable<RawEvent>): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const itemsOf = (events: RawEvent[]): RawItem[] => events.filter((e): e is RawItem => e.kind === 'item');

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><p>${body}</p></body></html>`;

const LONG = 'Текст сторінки, достатньо довгий для індексації. '.repeat(3);

describe('htmlDirItems yields what it read and decides nothing', () => {
  it('yields a short page and a page under an excluded path, both as items', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-html-'));
    try {
      await mkdir(join(dir, 'private'));
      await writeFile(join(dir, 'short.html'), page('Коротка', 'Мало.'));
      await writeFile(join(dir, 'private', 'page.html'), page('Закрита', LONG));
      const ctx = { ...loaderContext(), classifier: new UrlClassifier([], ['^/private/'], 'page') };

      const events = await collect(htmlDirItems({ type: 'html-dir', enabled: true, path: dir }, ctx));

      expect(events.every((e) => e.kind === 'item')).toBe(true);
      expect(itemsOf(events).map((i) => i.origin).sort()).toEqual(['html-dir:private/page.html', 'html-dir:short.html']);
      expect(itemsOf(events).find((i) => i.origin === 'html-dir:private/page.html')?.path).toBe('/private/page.html');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a missing directory yields one warning and one incomplete, and no items', async () => {
    const dir = join(tmpdir(), 'loader-items-absent-', 'no-such-dir');
    const events = await collect(htmlDirItems({ type: 'html-dir', enabled: true, path: dir }, loaderContext()));
    expect(events).toEqual([
      { kind: 'warning', message: expect.stringMatching(/^html-dir: directory not found: /) },
      { kind: 'incomplete', reason: expect.stringMatching(/^html-dir .*: directory not found$/) },
    ]);
  });
});

describe('fileItems yields what it read and decides nothing', () => {
  it('a Markdown file is a text item whose id falls back to the file name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-files-'));
    try {
      // Five characters: far below minContentChars, and still an item, because the pipeline decides.
      await writeFile(join(dir, 'faq.md'), '# Питання\n\nКоротко.');

      const events = await collect(fileItems({ type: 'files', enabled: true, path: dir }, loaderContext()));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'item',
        origin: 'files:faq.md',
        body: { kind: 'text', title: 'Питання' },
        documentId: 'faq',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a JSON array element gets the origin files:<file>[<index>]', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-json-'));
    try {
      const doc = (title: string) => ({ title, content: LONG });
      await writeFile(join(dir, 'x.json'), JSON.stringify([doc('Перший'), doc('Другий')]));

      const items = itemsOf(await collect(fileItems({ type: 'files', enabled: true, path: dir }, loaderContext())));

      expect(items.map((i) => i.origin)).toEqual(['files:x.json[0]', 'files:x.json[1]']);
      expect(items[1]).toMatchObject({ documentId: 'x#1', body: { kind: 'text', title: 'Другий' } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('manualItems yields what it read and decides nothing', () => {
  it('a record is a record body, source type manual, id manual/<id>', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-manual-'));
    try {
      await mkdir(join(dir, 'records'));
      await writeFile(
        join(dir, 'records', 'rec-1.json'),
        JSON.stringify({ id: 'rec-1', title: 'Оплата', questions: ['скільки коштує'], answer: 'Проживання коштує 1250 грн.' }),
      );

      const events = await collect(manualItems(dir, loaderContext()));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'item',
        origin: 'manual:records/rec-1.json',
        body: { kind: 'record', title: 'Оплата' },
        sourceType: 'manual',
        documentId: 'manual/rec-1',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('an expired record is a skip event, not an item', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-expired-'));
    try {
      await mkdir(join(dir, 'records'));
      await writeFile(
        join(dir, 'records', 'old.json'),
        JSON.stringify({ id: 'old', title: 'Старе', questions: [], answer: 'Відповідь.', valid_until: '2020-01-01' }),
      );
      const events = await collect(manualItems(dir, loaderContext()));
      expect(events).toEqual([{ kind: 'skip', origin: 'manual:records/old.json', reason: 'expired (valid_until 2020-01-01)' }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('an uploaded Markdown file is a text item with id manual/upload/<name>', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-upload-'));
    try {
      await mkdir(join(dir, 'uploads'));
      await writeFile(join(dir, 'uploads', 'umovy.md'), '# Умови вступу\n\nДетальні умови вступу на 2026 рік.');

      const events = await collect(manualItems(dir, loaderContext()));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'item',
        origin: 'manual:uploads/umovy.md',
        body: { kind: 'text', title: 'Умови вступу' },
        documentId: 'manual/upload/umovy',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('sqlItems yields what it read and decides nothing', () => {
  it('a row is a record item with id sql:<table>:<id>', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loader-items-sql-'));
    const file = join(dir, 'shop.db');
    try {
      const db = new DatabaseSync(file);
      db.exec(`
        CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, description TEXT, price REAL, currency TEXT, category TEXT, is_published INTEGER);
        INSERT INTO products VALUES (1, 'Cable', 'USB-C cable, 2 m', 5.5, 'EUR', 'Accessories', 1);
        INSERT INTO products VALUES (3, 'Hidden', 'Not published', 1, 'EUR', 'Other', 0);
      `);
      db.close();
      const source = sourceConfigSchema.parse({
        type: 'sql',
        driver: 'sqlite',
        connection: file,
        tables: [
          {
            table: 'products',
            primaryKey: 'id',
            columns: ['name', 'description', 'price', 'currency', 'category'],
            where: 'is_published = 1',
            limit: 100,
            template: 'Товар: {name}. Ціна: {price} {currency}. {description}',
            titleColumn: 'name',
            urlTemplate: '/product/{id}',
            sourceType: 'other',
          },
        ],
      }) as Extract<SourceConfig, { type: 'sql' }>;

      const events = await collect(sqlItems(source, loaderContext()));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'item',
        origin: 'sql:products',
        body: { kind: 'record', title: 'Cable' },
        url: '/product/1',
        documentId: 'sql:products:1',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('crawlerItems yields what it read and decides nothing', () => {
  it('a fetched page is an html item whose origin is the page URL', async () => {
    const server = await serve(() => ({ '/': { body: page('Головна', LONG) } }));
    try {
      const events = await collect(crawlerItems(crawlerSource(`${server.origin}/`, { maxPages: 1 }), loaderContext()));
      const items = itemsOf(events);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: 'item', origin: `${server.origin}/`, body: { kind: 'html' }, path: '/', url: '/' });
    } finally {
      await server.close();
    }
  });

  it('a crawler with no start URL yields one warning and no items', async () => {
    const events = await collect(crawlerItems(crawlerSource('', { startUrls: [] }), loaderContext()));
    expect(events).toEqual([{ kind: 'warning', message: 'crawler: no startUrl or startUrls configured' }]);
  });
});

describe('loadDocuments with an empty config', () => {
  it('no sources, no manual directory: an empty result with no warnings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loader-items-empty-'));
    try {
      const config = {
        defaultLanguage: 'uk',
        minContentChars: 20,
        sources: [],
        html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
        documents: documentsConfigSchema.parse({ cacheDir: join(root, 'cache') }),
        exclude: [],
        sourceTypes: [],
        sectionTypes: [],
        hubPages: [],
        manualDir: join(root, 'no-manual'),
        defaultSourceType: 'page',
      } satisfies IndexingConfig;

      expect(await loadDocuments(config)).toEqual({ documents: [], skipped: [], warnings: [], incomplete: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('loadDocuments: sources in their configured order', () => {
  it('returns documents in source order and drops the second duplicate document_id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loader-items-order-'));
    try {
      const one = join(root, 'one');
      const two = join(root, 'two');
      await mkdir(one);
      await mkdir(two);
      const body = '# Заголовок\n\n' + LONG;
      await writeFile(join(one, 'one-doc.md'), body);
      await writeFile(join(one, 'shared.md'), body);
      await writeFile(join(two, 'shared.md'), body.replace('Заголовок', 'Дубль'));
      await writeFile(join(two, 'two-doc.md'), body);

      const config = {
        defaultLanguage: 'uk',
        minContentChars: 20,
        sources: [
          { type: 'files', enabled: true, path: one },
          { type: 'files', enabled: true, path: two },
        ],
        html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
        documents: documentsConfigSchema.parse({ cacheDir: join(root, 'cache') }),
        exclude: [],
        sourceTypes: [],
        sectionTypes: [],
        hubPages: [],
        manualDir: join(root, 'no-manual'),
        defaultSourceType: 'page',
      } satisfies IndexingConfig;

      const result = await loadDocuments(config);

      expect(result.documents.map((d) => d.document_id)).toEqual(['one-doc', 'shared', 'two-doc']);
      expect(result.documents.find((d) => d.document_id === 'shared')?.title).toBe('Заголовок');
      expect(result.skipped).toEqual([expect.objectContaining({ reason: 'duplicate document_id "shared"' })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
