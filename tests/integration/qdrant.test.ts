import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { KnowledgeIndexer } from '../../src/knowledge/indexer.js';
import type { KnowledgeDocument } from '../../src/knowledge/types.js';
import { assertQdrantReachable, createQdrantClient } from '../../src/qdrant/client.js';
import { aliasTarget, dropCollection } from '../../src/qdrant/collection.js';
import { KnowledgeRepository } from '../../src/qdrant/repository.js';
import { Embedder } from '../../src/rag/embedding.js';

const documents: KnowledgeDocument[] = [
  {
    document_id: 'contacts',
    title: 'Контакти',
    url: '/contacts/',
    content: 'Адреса: м. Чернівці, вул. Сторожинецька, 101.\n\nТелефон: +38 (0372) 54-71-73.\n\nE-mail: iftcs@chnu.edu.ua',
    source_type: 'contact',
    language: 'uk',
  },
  {
    document_id: 'course-b2',
    title: 'Англійська B2',
    url: '/courses/b2/',
    content: '## Опис\nКурс англійської мови рівня B2 для дорослих. Заняття двічі на тиждень онлайн.\n\n## Ціна\nКурс B2 коштує 2500 грн на місяць.',
    source_type: 'course',
    language: 'uk',
  },
  {
    document_id: 'news-football',
    title: 'Срібло з футзалу',
    url: '/news/futzal/',
    content: 'Збірна команда інституту стала срібним призером університетських змагань із футзалу.',
    source_type: 'news',
    language: 'uk',
  },
];

describe('Qdrant knowledge index', () => {
  const client = createQdrantClient({ url: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY, timeoutMs: env.QDRANT_TIMEOUT_MS });
  const repository = new KnowledgeRepository(client, `test_knowledge_${randomUUID().slice(0, 8)}`);
  let embedder: Embedder;
  let indexer: KnowledgeIndexer;

  beforeAll(async () => {
    await assertQdrantReachable(client, env.QDRANT_URL);
    embedder = await Embedder.create({
      model: env.EMBEDDING_MODEL,
      dtype: env.EMBEDDING_DTYPE,
      batchSize: 8,
      cacheDir: env.MODELS_CACHE_DIR,
    });
    indexer = new KnowledgeIndexer({ client, repository, embedder, chunkSize: 450, chunkOverlap: 80 });
  }, 600_000);

  // indexAll() publishes through an alias, and Qdrant ignores a delete addressed to an alias, so
  // the alias and the collection behind it both have to go.
  afterAll(() => dropCollection(client, repository.collection));

  it('indexes every document', async () => {
    const stats = await indexer.indexAll(documents);
    expect(stats).toMatchObject({ documents: 3, errors: 0 });
    expect(stats.indexed).toBe(stats.chunks);
    expect(await repository.countPoints()).toBe(stats.chunks);
    // Published through an alias, so the next rebuild can swap in without downtime.
    expect(await aliasTarget(client, repository.collection)).toMatch(new RegExp('^' + repository.collection + '_[0-9]{14}_[0-9a-f]{6}$'));
  });

  it('finds the relevant document by meaning', async () => {
    const search = async (q: string) => repository.search(await embedder.embedQuery(q), 3);
    expect((await search('Який номер телефону інституту?'))[0]!.payload.document_id).toBe('contacts');
    expect((await search('Скільки коштує англійська?'))[0]!.payload.document_id).toBe('course-b2');
    expect((await search('спортивні досягнення студентів'))[0]!.payload.document_id).toBe('news-football');
  });

  it('stores the payload required by the spec', async () => {
    const [hit] = await repository.search(await embedder.embedQuery('ціна курсу B2'), 1, { filter: { sourceTypes: ['course'] } });
    expect(hit!.payload).toMatchObject({
      title: 'Англійська B2',
      source: '/courses/b2/',
      source_type: 'course',
      language: 'uk',
      document_id: 'course-b2',
      chunk_index: 0,
    });
    expect(hit!.payload.text).toContain('2500 грн');
    expect(Date.parse(hit!.payload.updated_at)).not.toBeNaN();
  });

  it('does not create duplicates on a repeated run', async () => {
    const before = await repository.countPoints();
    const stats = await indexer.update(documents);
    expect(stats).toMatchObject({ unchanged: 3, created: 0, changed: 0, deleted: 0, indexed: 0 });
    expect(await repository.countPoints()).toBe(before);
  });

  it('re-indexes a changed document and removes a deleted one', async () => {
    const changed = documents.map((d) =>
      d.document_id === 'course-b2' ? { ...d, content: d.content.replace('2500 грн', '2700 грн') } : d,
    );
    const stats = await indexer.update(changed.filter((d) => d.document_id !== 'news-football'));
    expect(stats).toMatchObject({ changed: 1, unchanged: 1, deleted: 1, errors: 0 });

    const [hit] = await repository.search(await embedder.embedQuery('ціна курсу B2'), 1, { filter: { documentId: 'course-b2' } });
    expect(hit!.payload.text).toContain('2700 грн');
    expect(await repository.countPoints('news-football')).toBe(0);
    expect(await repository.countPoints('course-b2')).toBe(hit!.payload.chunk_count);
  });

  it('deletes a document by id', async () => {
    expect(await repository.deleteDocument('contacts')).toBeGreaterThan(0);
    expect(await repository.countPoints('contacts')).toBe(0);
  });
});
