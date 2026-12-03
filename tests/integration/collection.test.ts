import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { KnowledgeIndexer } from '../../src/knowledge/indexer.js';
import type { KnowledgeDocument } from '../../src/knowledge/types.js';
import { assertQdrantReachable, createQdrantClient } from '../../src/qdrant/client.js';
import { DENSE_VECTOR, indexContract, KEYWORD_INDEXES, SPARSE_VECTOR } from '../../src/knowledge/index-contract.js';
import {
  aliasTarget,
  collectionExists,
  createBuildCollection,
  dropCollection,
  ensureCollection,
  promoteCollection,
  removeStaleBuilds,
  resolveCollection,
} from '../../src/qdrant/collection.js';
import { KnowledgeRepository, type KnowledgePoint } from '../../src/qdrant/repository.js';
import type { Embedder } from '../../src/rag/embedding.js';

const DIMENSION = 4;
const client = createQdrantClient({ url: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY, timeoutMs: env.QDRANT_TIMEOUT_MS });

/** No real model is needed: this suite is about the collection layout, not about embeddings. */
const fakeEmbedder = (embedPassages: (texts: string[]) => Promise<number[][]>) =>
  ({
    model: 'fake',
    dtype: 'q8',
    dimension: DIMENSION,
    maxTokens: 512,
    passageOverhead: 3,
    countTokens: (text: string) => text.split(/\s+/).filter(Boolean).length,
    embedPassages,
  }) as unknown as Embedder;

const working = fakeEmbedder(async (texts) => texts.map(() => [1, 0, 0, 0]));
const broken = fakeEmbedder(async () => {
  throw new Error('embedding backend is down');
});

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

function point(id: string, documentId: string): KnowledgePoint {
  return {
    id,
    vector: { dense: [1, 0, 0, 0], sparse: { indices: [7], values: [1] } },
    payload: {
      text: documentId, title: documentId, source: `/${documentId}/`, source_type: 'page', language: 'uk',
      chunk_index: 0, chunk_count: 1, document_id: documentId, updated_at: '', indexed_at: '', content_hash: 'h',
      contract_search: 's', contract_build: 'b',
    },
  };
}

describe('collection aliases', () => {
  let base: string;

  beforeAll(() => assertQdrantReachable(client, env.QDRANT_URL), 30_000);
  afterEach(() => dropCollection(client, base));

  const setup = () => {
    base = `alias_test_${randomUUID().slice(0, 8)}`;
    return new KnowledgeRepository(client, base);
  };

  it('publishes a new index through an alias', async () => {
    const repository = setup();
    expect(await resolveCollection(client, base)).toBeUndefined();

    await ensureCollection(client, base, DIMENSION);
    const target = await aliasTarget(client, base);
    expect(target).toMatch(new RegExp('^' + base + '_[0-9]{14}_[0-9a-f]{6}$'));
    expect(await resolveCollection(client, base)).toBe(target);
    // A second call keeps the published collection instead of building another one.
    await ensureCollection(client, base, DIMENSION);
    expect(await aliasTarget(client, base)).toBe(target);
    expect(await repository.countPoints()).toBe(0);
  });

  it('indexes only the fields that are filtered on', async () => {
    setup();
    await ensureCollection(client, base, DIMENSION);
    const info = await client.getCollection((await aliasTarget(client, base))!);
    expect(Object.keys(info.payload_schema ?? {}).sort()).toEqual([...KEYWORD_INDEXES].sort());
  });

  it('swaps a finished build in without a gap, and drops what it replaced', async () => {
    const repository = setup();
    await ensureCollection(client, base, DIMENSION);
    const previous = (await aliasTarget(client, base))!;
    await repository.upsert([point('11111111-1111-5111-8111-111111111111', 'old')]);

    const build = await createBuildCollection(client, base, DIMENSION);
    await repository.withCollection(build).upsert([point('22222222-2222-5222-8222-222222222222', 'new')]);
    // The build stays invisible until it is promoted.
    expect(await repository.countPoints()).toBe(1);
    expect(await repository.countPoints('new')).toBe(0);

    await promoteCollection(client, base, build);
    expect(await aliasTarget(client, base)).toBe(build);
    expect(await collectionExists(client, previous)).toBe(false);
    expect(await repository.countPoints('new')).toBe(1);
    expect(await repository.countPoints('old')).toBe(0);
  });

  // Build names used to be a second-precision timestamp, so two builds started in the same second
  // got the same name and the second one deleted the collection the public name pointed at.
  it('never reuses a build name, even within the same second', async () => {
    setup();
    await ensureCollection(client, base, DIMENSION);
    const published = (await aliasTarget(client, base))!;

    const first = await createBuildCollection(client, base, DIMENSION);
    const second = await createBuildCollection(client, base, DIMENSION);

    expect(first).not.toBe(second);
    expect(await aliasTarget(client, base)).toBe(published);
    expect(await collectionExists(client, published)).toBe(true);
  });

  it('sweeps builds left by an interrupted run but keeps the published one', async () => {
    setup();
    await ensureCollection(client, base, DIMENSION);
    const published = (await aliasTarget(client, base))!;
    const orphan = await createBuildCollection(client, base, DIMENSION);

    expect(await removeStaleBuilds(client, base)).toEqual([orphan]);
    expect(await collectionExists(client, orphan)).toBe(false);
    expect(await aliasTarget(client, base)).toBe(published);
  });

  // Per-document failures are tolerated while indexing, so without a guard a rebuild against a dead
  // embedding backend would replace a working index with an empty one.
  it('keeps the previous index when a rebuild mostly fails', async () => {
    const repository = setup();
    await ensureCollection(client, base, DIMENSION);
    const published = (await aliasTarget(client, base))!;
    await repository.upsert([point('11111111-1111-5111-8111-111111111111', 'old')]);

    const indexer = new KnowledgeIndexer({ client, repository, embedder: broken, chunkSize: 200, chunkOverlap: 20 });
    await expect(indexer.indexAll([doc('a'), doc('b')])).rejects.toThrow(/discarding the build/);

    expect(await aliasTarget(client, base)).toBe(published);
    expect(await repository.countPoints('old')).toBe(1);
    const leftovers = (await client.getCollections()).collections.map((c) => c.name).filter((n) => n.startsWith(`${base}_`));
    expect(leftovers).toEqual([published]);
  });

  it('replaces the whole index when a rebuild succeeds', async () => {
    const repository = setup();
    await ensureCollection(client, base, DIMENSION);
    await repository.upsert([point('11111111-1111-5111-8111-111111111111', 'old')]);

    const indexer = new KnowledgeIndexer({ client, repository, embedder: working, chunkSize: 200, chunkOverlap: 20 });
    const stats = await indexer.indexAll([doc('a'), doc('b')]);

    expect(stats).toMatchObject({ created: 2, errors: 0 });
    expect(await repository.countPoints('old')).toBe(0);
    expect(await repository.countPoints('a')).toBe(1);
  });

  it('migrates an index built before aliases existed', async () => {
    setup();
    await client.createCollection(base, {
      vectors: { [DENSE_VECTOR]: { size: DIMENSION, distance: 'Cosine' } },
      sparse_vectors: { [SPARSE_VECTOR]: { modifier: 'idf' } },
    });
    expect(await resolveCollection(client, base)).toBe(base);

    const build = await createBuildCollection(client, base, DIMENSION);
    await promoteCollection(client, base, build);

    expect(await aliasTarget(client, base)).toBe(build);
    expect((await client.getCollections()).collections.map((c) => c.name)).not.toContain(base);
  });

  it('rejects a collection built with a different distance metric', async () => {
    setup();
    await client.createCollection(base, {
      vectors: { [DENSE_VECTOR]: { size: DIMENSION, distance: 'Dot' } },
      sparse_vectors: { [SPARSE_VECTOR]: { modifier: 'idf' } },
    });
    await expect(ensureCollection(client, base, DIMENSION)).rejects.toThrow(/distance/i);
  });

  it('rejects a collection built with a different vector size', async () => {
    setup();
    await client.createCollection(base, {
      vectors: { [DENSE_VECTOR]: { size: DIMENSION + 1, distance: 'Cosine' } },
      sparse_vectors: { [SPARSE_VECTOR]: { modifier: 'idf' } },
    });
    await expect(ensureCollection(client, base, DIMENSION)).rejects.toThrow(/vector layout/i);
  });

  it('rejects a sparse vector without the IDF modifier, which query weights rely on', async () => {
    setup();
    await client.createCollection(base, {
      vectors: { [DENSE_VECTOR]: { size: DIMENSION, distance: 'Cosine' } },
      sparse_vectors: { [SPARSE_VECTOR]: {} },
    });
    await expect(ensureCollection(client, base, DIMENSION)).rejects.toThrow(/idf/i);
  });

  // An index built before the contract existed: the old four keyword indexes and unstamped chunks.
  // It has to keep working without a rebuild; only a warning and the missing indexes are expected.
  it('accepts a pre-contract index, adds the missing indexes and counts its chunks as unstamped', async () => {
    const repository = setup();
    await client.createCollection(base, {
      vectors: { [DENSE_VECTOR]: { size: DIMENSION, distance: 'Cosine' } },
      sparse_vectors: { [SPARSE_VECTOR]: { modifier: 'idf' } },
    });
    for (const field of ['document_id', 'source_type', 'language', 'content_hash']) {
      await client.createPayloadIndex(base, { field_name: field, field_schema: 'keyword', wait: true });
    }
    const legacy = point('22222222-2222-5222-8222-222222222222', 'legacy');
    const { contract_search: _s, contract_build: _b, ...unstamped } = legacy.payload;
    await client.upsert(base, { wait: true, points: [{ id: legacy.id, vector: { [DENSE_VECTOR]: legacy.vector.dense, [SPARSE_VECTOR]: legacy.vector.sparse }, payload: unstamped }] });

    const contract = indexContract({ embedding: { model: 'fake', dtype: 'q8' }, chunkSize: 200, chunkOverlap: 20 });
    expect(await repository.contractCounts(contract)).toEqual({ total: 1, unstamped: 1, otherSearch: 0, otherBuild: 0 });
    await ensureCollection(client, base, DIMENSION);
    const info = await client.getCollection(base);
    expect(Object.keys(info.payload_schema ?? {}).sort()).toEqual([...KEYWORD_INDEXES].sort());

    const indexer = new KnowledgeIndexer({ client, repository, embedder: working, chunkSize: 200, chunkOverlap: 20 });
    const stats = await indexer.update([doc('legacy')]);
    expect(stats.changed + stats.created).toBe(1);
    expect(await repository.contractCounts(indexer.contract)).toEqual({ total: 1, unstamped: 0, otherSearch: 0, otherBuild: 0 });
  });
});
