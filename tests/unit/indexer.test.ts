import { describe, expect, it } from 'vitest';
import { KnowledgeIndexer } from '../../src/knowledge/indexer.js';
import type { KnowledgeDocument } from '../../src/knowledge/types.js';
import type { DocumentState, KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Embedder } from '../../src/rag/embedding.js';

const makeEmbedder = (dtype = 'q8') =>
  ({
    model: 'fake',
    dtype,
    dimension: 4,
    maxTokens: 512,
    passageOverhead: 3,
    countTokens: (text: string) => text.split(/\s+/).filter(Boolean).length,
    embedPassages: async (texts: string[]) => texts.map(() => [0, 0, 0, 1]),
  }) as unknown as Embedder;

const embedder = {
  model: 'fake',
  dtype: 'q8',
  dimension: 4,
  maxTokens: 512,
  passageOverhead: 3,
  countTokens: (text: string) => text.split(/\s+/).filter(Boolean).length,
  embedPassages: async (texts: string[]) => texts.map(() => [0, 0, 0, 1]),
} as unknown as Embedder;

type AliasAction = { create_alias?: { alias_name: string; collection_name: string }; delete_alias?: { alias_name: string } };

/**
 * In-memory stand-in for the parts of the Qdrant API the indexer touches. It tracks collections
 * and aliases for real, so promoting a build and sweeping stale builds behave as they do live.
 */
function fakeClient(existing: string[] = ['test']) {
  const collections = new Set(existing);
  const aliases = new Map<string, string>();
  const client = {
    collectionExists: async (name: string) => ({ exists: collections.has(name) }),
    getCollections: async () => ({ collections: [...collections].map((name) => ({ name })) }),
    getCollection: async () => ({
      config: { params: { vectors: { dense: { size: 4, distance: 'Cosine' } }, sparse_vectors: { text: { modifier: 'idf' } } } },
    }),
    createCollection: async (name: string) => collections.add(name) && true,
    deleteCollection: async (name: string) => collections.delete(name),
    createPayloadIndex: async () => ({}),
    getAliases: async () => ({
      aliases: [...aliases].map(([alias_name, collection_name]) => ({ alias_name, collection_name })),
    }),
    updateCollectionAliases: async ({ actions }: { actions: AliasAction[] }) => {
      for (const action of actions) {
        if (action.delete_alias) aliases.delete(action.delete_alias.alias_name);
        if (action.create_alias) aliases.set(action.create_alias.alias_name, action.create_alias.collection_name);
      }
      return true;
    },
  };
  return { collections, aliases, client: client as never };
}

const newClient = () => fakeClient().client;

function doc(id: string): KnowledgeDocument {
  return {
    document_id: id,
    title: `Сторінка ${id}`,
    url: `/${id}/`,
    content: `Достатньо тексту для одного чанка документа ${id}.`,
    source_type: 'page',
    language: 'uk',
  };
}

/** Repository holding `indexed` document ids, recording deletions and stale-chunk pruning. */
function repositoryWith(indexed: string[]) {
  const deleted: string[] = [];
  const pruned: string[] = [];
  const repository = {
    collection: 'test',
    documentStates: async () =>
      new Map<string, DocumentState>(indexed.map((id) => [id, { contentHash: 'stale', mixed: false, chunkCount: 1, points: 1 }])),
    upsert: async () => {},
    // A full re-index fills a build collection through this; the same recorders are reused so the
    // test can still see whether anything was upserted or pruned.
    withCollection: () => repository,
    deleteStaleChunks: async (id: string) => {
      pruned.push(id);
    },
    deleteDocument: async (id: string) => {
      deleted.push(id);
      return 1;
    },
  } as unknown as KnowledgeRepository;
  return { repository, deleted, pruned };
}

const indexerFor = (repository: KnowledgeRepository) =>
  new KnowledgeIndexer({ client: newClient(), repository, embedder, chunkSize: 200, chunkOverlap: 20 });

const ids = (count: number, prefix = 'p') => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe('KnowledgeIndexer.update deletion guard', () => {
  it('prunes documents that are gone from the sources', async () => {
    const { repository, deleted } = repositoryWith(['a', 'b', 'gone']);
    const stats = await indexerFor(repository).update([doc('a'), doc('b')]);
    expect(deleted).toEqual(['gone']);
    expect(stats).toMatchObject({ deleted: 1, deletionsSkipped: 0 });
  });

  it('keeps them when a source did not load completely', async () => {
    const { repository, deleted } = repositoryWith(['a', 'b', 'gone']);
    const stats = await indexerFor(repository).update([doc('a'), doc('b')], { allowDeletions: false });
    expect(deleted).toEqual([]);
    expect(stats).toMatchObject({ deleted: 0, deletionsSkipped: 1 });
  });

  // A crawler that hit a dead site returns few documents; that must not empty the collection.
  it('refuses to prune more than a fifth of a real-sized index', async () => {
    const indexed = ids(60);
    const { repository, deleted } = repositoryWith(indexed);
    const stats = await indexerFor(repository).update(indexed.slice(0, 40).map(doc));
    expect(deleted).toEqual([]);
    expect(stats).toMatchObject({ deleted: 0, deletionsSkipped: 20 });
  });

  it('still prunes a small share of a real-sized index', async () => {
    const indexed = ids(60);
    const { repository, deleted } = repositoryWith(indexed);
    const stats = await indexerFor(repository).update(indexed.slice(0, 55).map(doc));
    expect(deleted).toHaveLength(5);
    expect(stats).toMatchObject({ deleted: 5, deletionsSkipped: 0 });
  });

  it('refuses to run at all with no documents', async () => {
    const { repository } = repositoryWith(['a']);
    await expect(indexerFor(repository).update([])).rejects.toThrow(/refusing/i);
  });
});

describe('KnowledgeIndexer.contentHash', () => {
  const settings = { client: newClient(), chunkSize: 200, chunkOverlap: 20 };
  const hashWith = (dtype: string) =>
    new KnowledgeIndexer({ ...settings, repository: repositoryWith([]).repository, embedder: makeEmbedder(dtype) }).contentHash(doc('a'));

  // Without dtype in the hash, switching precision leaves every document "unchanged": the stored
  // vectors stay at the old precision while queries are embedded with the new one.
  it('changes when the embedding precision changes', () => {
    expect(hashWith('q8')).not.toBe(hashWith('fp32'));
  });

  it('is stable for the same settings', () => {
    expect(hashWith('q8')).toBe(hashWith('q8'));
  });
});

describe('KnowledgeIndexer stale-chunk pruning', () => {
  it('is skipped for a new document, which has nothing older stored', async () => {
    const { repository, pruned } = repositoryWith(['known']);
    await indexerFor(repository).update([doc('known'), doc('fresh')]);
    expect(pruned).toEqual(['known']);
  });

  it('is skipped entirely by a full re-index, which starts from an empty collection', async () => {
    const { repository, pruned } = repositoryWith([]);
    const stats = await indexerFor(repository).indexAll([doc('a'), doc('b')]);
    expect(pruned).toEqual([]);
    expect(stats).toMatchObject({ created: 2, errors: 0 });
  });
});

describe('KnowledgeIndexer section types', () => {
  // A council page lists the current members and, further down, minutes from years ago naming
  // whoever was secretary then. Only the members may answer "who is the secretary".
  it('gives chunks of a matching section their own type and leaves the rest of the page alone', async () => {
    const upserted: { payload: { source_type: string; section?: string } }[] = [];
    const repository = {
      ...repositoryWith([]).repository,
      upsert: async (points: typeof upserted) => void upserted.push(...points),
    } as unknown as KnowledgeRepository;
    repository.withCollection = () => repository;
    const council: KnowledgeDocument = {
      ...doc('rada'),
      source_type: 'teacher',
      content: [
        '## Склад методичної ради',
        ...Array.from({ length: 30 }, (_, i) => `Член ради номер ${i} — посада, пошта.`),
        '## Порядки денні засідань',
        ...Array.from({ length: 30 }, (_, i) => `Протокол ${i}. Секретар: Тетяна ФАЛІНСЬКА. Присутні члени ради.`),
      ].join('\n'),
    };
    const indexer = new KnowledgeIndexer({
      client: newClient(),
      repository,
      embedder,
      chunkSize: 120,
      chunkOverlap: 0,
      sectionTypes: [{ pattern: '^порядк\\S* денн', type: 'page' }],
    });
    await indexer.indexAll([council]);
    const typeOf = (section: string) => [...new Set(upserted.filter((p) => p.payload.section === section).map((p) => p.payload.source_type))];
    expect(typeOf('Склад методичної ради')).toEqual(['teacher']);
    expect(typeOf('Порядки денні засідань')).toEqual(['page']);
  });

  it('re-indexes everything when the rules change', () => {
    const base = { repository: repositoryWith([]).repository, embedder, chunkSize: 200, chunkOverlap: 20, client: newClient() };
    const before = new KnowledgeIndexer(base).contentHash(doc('a'));
    const after = new KnowledgeIndexer({ ...base, sectionTypes: [{ pattern: 'протокол', type: 'page' }] }).contentHash(doc('a'));
    expect(after).not.toBe(before);
  });
});
