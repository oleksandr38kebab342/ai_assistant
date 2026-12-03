import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeIndexer } from '../../src/knowledge/indexer.js';
import {
  buildCollectionName,
  canonicalJson,
  CHUNKER_VERSION,
  CONTRACT_VERSION,
  contractStamp,
  describeContractDrift,
  DENSE_VECTOR,
  documentHash,
  indexContract,
  isBuildCollectionName,
  isChunkPayload,
  type IndexSettings,
} from '../../src/knowledge/index-contract.js';
import { ocrCacheKey, type OcrOptions } from '../../src/knowledge/ocr.js';
import type { KnowledgeDocument } from '../../src/knowledge/types.js';
import { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Embedder } from '../../src/rag/embedding.js';
import { SPARSE_TOKENIZER } from '../../src/rag/sparse.js';

const embedder = {
  model: 'fake',
  dtype: 'q8',
  dimension: 4,
  maxTokens: 512,
  passageOverhead: 3,
  countTokens: (text: string) => text.split(/\s+/).filter(Boolean).length,
  embedPassages: async (texts: string[]) => texts.map(() => [0, 0, 0, 1]),
} as unknown as Embedder;

const baseSettings: IndexSettings = {
  embedding: { model: 'intfloat/multilingual-e5-small', dtype: 'q8' },
  chunkSize: 400,
  chunkOverlap: 50,
  sectionTypes: [
    { pattern: '^порядк\\S* денн', type: 'page' },
    { pattern: '^склад', type: 'teacher' },
  ],
};

function doc(id: string, content = `Достатньо тексту для одного чанка документа ${id}.`): KnowledgeDocument {
  return { document_id: id, title: `Сторінка ${id}`, url: `/${id}/`, content, source_type: 'page', language: 'uk' };
}

const longContent = Array.from({ length: 60 }, (_, i) => `Речення номер ${i} про розклад занять і факультет.`).join('\n');

// ---------------------------------------------------------------------------------------------
// In-memory Qdrant. It evaluates the filter shapes the repository sends (must / must_not with
// match.value, match.any and is_empty), so counts and deletions come from the data, not from
// hand-written answers. Unknown condition shapes throw, so a new query form cannot pass silently.
// ---------------------------------------------------------------------------------------------

type Payload = Record<string, unknown>;
type Condition = { key?: string; match?: { value?: unknown; any?: unknown[] }; is_empty?: { key: string } };
type Filter = { must?: Condition[]; must_not?: Condition[] };
interface Stored {
  id: string | number;
  payload: unknown;
  vector?: unknown;
}

const asRecord = (payload: unknown): Payload => (payload && typeof payload === 'object' ? (payload as Payload) : {});

function conditionHolds(payload: unknown, c: Condition): boolean {
  const record = asRecord(payload);
  if (c.is_empty) {
    const v = record[c.is_empty.key];
    return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
  }
  if (c.key !== undefined && c.match && 'value' in c.match) return record[c.key] === c.match.value;
  if (c.key !== undefined && c.match && 'any' in c.match) return (c.match.any ?? []).includes(record[c.key]);
  throw new Error(`fake Qdrant: unsupported condition ${JSON.stringify(c)}`);
}

function matches(payload: unknown, filter?: Filter): boolean {
  if (!filter) return true;
  return (
    (filter.must ?? []).every((c) => conditionHolds(payload, c)) &&
    !(filter.must_not ?? []).some((c) => conditionHolds(payload, c))
  );
}

function fakeQdrant(seed: unknown[] = []) {
  let stored: Stored[] = seed.map((payload, i) => ({ id: `seed-${i}`, payload }));
  const queries: { using?: string; with_payload?: boolean }[] = [];
  const client = {
    count: async (_collection: string, args: { filter?: Filter }) => ({
      count: stored.filter((p) => matches(p.payload, args.filter)).length,
    }),
    query: async (_collection: string, args: { using?: string; with_payload?: boolean; limit: number; filter?: Filter }) => {
      queries.push({ using: args.using, with_payload: args.with_payload });
      const hits = stored.filter((p) => matches(p.payload, args.filter)).slice(0, args.limit);
      return { points: hits.map((p, i) => ({ id: p.id, score: 0.9 - i * 0.1, payload: p.payload })) };
    },
    scroll: async () => ({ points: stored.map((p) => ({ id: p.id, payload: p.payload })), next_page_offset: null }),
    upsert: async (_collection: string, args: { points: Stored[] }) => {
      for (const point of args.points) {
        stored = [...stored.filter((p) => p.id !== point.id), { id: point.id, payload: point.payload, vector: point.vector }];
      }
    },
    delete: async (_collection: string, args: { filter?: Filter }) => {
      stored = stored.filter((p) => !matches(p.payload, args.filter));
    },
  };
  return { client, queries, points: () => stored };
}

type FakeQdrant = ReturnType<typeof fakeQdrant>;
const repositoryOver = (fake: FakeQdrant) => new KnowledgeRepository(fake.client as never, 'test');
const indexerOver = (fake: FakeQdrant, chunkSize: number, chunkOverlap: number) =>
  new KnowledgeIndexer({ client: fake.client as never, repository: repositoryOver(fake), embedder, chunkSize, chunkOverlap });

// ---------------------------------------------------------------------------------------------

describe('canonicalJson', () => {
  it('serializes the same value identically when keys are listed in a different order, nested too', () => {
    const a = { b: 1, a: { d: [{ y: 2, x: 1 }], c: 'ї' } };
    const b = { a: { c: 'ї', d: [{ x: 1, y: 2 }] }, b: 1 };
    // Guard against a vacuous pass: the plain serializations really do differ.
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"c":"ї","d":[{"x":1,"y":2}]},"b":1}');
  });

  it('keeps array order, since the first matching section type wins', () => {
    expect(canonicalJson([1, 2, 3])).not.toBe(canonicalJson([3, 2, 1]));
    expect(canonicalJson({ list: [{ id: 1 }, { id: 2 }] })).not.toBe(canonicalJson({ list: [{ id: 2 }, { id: 1 }] }));
    expect(canonicalJson({ list: ['a', 'b'] })).toBe('{"list":["a","b"]}');
  });

  it('drops undefined object fields, as JSON does, and keeps null', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ nested: { gone: undefined } })).toBe('{"nested":{}}');
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
  });
});

describe('documentHash and KnowledgeIndexer.contentHash', () => {
  const contract = indexContract(baseSettings);

  it('gives the same hash when the document fields are listed in a different order', () => {
    const d = doc('a');
    const reversed = Object.fromEntries(Object.entries(d).reverse()) as unknown as KnowledgeDocument;
    expect(Object.keys(reversed)).not.toEqual(Object.keys(d));
    expect(documentHash(reversed, contract)).toBe(documentHash(d, contract));
  });

  it('changes when the content, the title or the build contract changes', () => {
    const d = doc('a');
    const hash = documentHash(d, contract);
    expect(documentHash({ ...d, content: `${d.content} Новий абзац.` }, contract)).not.toBe(hash);
    expect(documentHash({ ...d, title: 'Інша назва' }, contract)).not.toBe(hash);
    expect(documentHash(d, indexContract({ ...baseSettings, chunkSize: 300 }))).not.toBe(hash);
  });

  it('KnowledgeIndexer.contentHash follows the same rules and uses the indexer contract', () => {
    const make = (settings: Partial<IndexSettings> = {}) =>
      new KnowledgeIndexer({
        client: fakeQdrant().client as never,
        repository: repositoryOver(fakeQdrant()),
        embedder,
        chunkSize: settings.chunkSize ?? 400,
        chunkOverlap: settings.chunkOverlap ?? 50,
      });
    const indexer = make();
    const d = doc('a');
    const reversed = Object.fromEntries(Object.entries(d).reverse()) as unknown as KnowledgeDocument;
    expect(indexer.contentHash(reversed)).toBe(indexer.contentHash(d));
    expect(indexer.contentHash(d)).toBe(documentHash(d, indexer.contract));
    expect(indexer.contentHash({ ...d, content: 'Інший текст' })).not.toBe(indexer.contentHash(d));
    expect(make({ chunkSize: 300 }).contentHash(d)).not.toBe(indexer.contentHash(d));
  });
});

describe('indexContract fingerprints', () => {
  const at = (overrides: Partial<IndexSettings>) => indexContract({ ...baseSettings, ...overrides });
  const withModel = (model: string) => at({ embedding: { ...baseSettings.embedding, model } });
  const withDtype = (dtype: string) => at({ embedding: { ...baseSettings.embedding, dtype } });

  it('fingerprints start with the contract version', () => {
    const contract = at({});
    expect(contract.search.startsWith(`v${CONTRACT_VERSION}-`)).toBe(true);
    expect(contract.build.startsWith(`v${CONTRACT_VERSION}-`)).toBe(true);
    expect(contract.search).toMatch(/^v\d+-[0-9a-f]{16}$/);
    expect(contract.build).toMatch(/^v\d+-[0-9a-f]{16}$/);
  });

  it('is deterministic for the same settings', () => {
    expect(at({})).toEqual(at({}));
  });

  it('changing the embedding model changes both search and build', () => {
    const before = at({});
    const after = withModel('some/other-model');
    expect(after.search).not.toBe(before.search);
    expect(after.build).not.toBe(before.build);
  });

  it('changing the embedding dtype changes both search and build', () => {
    const before = at({});
    const after = withDtype('fp32');
    expect(after.search).not.toBe(before.search);
    expect(after.build).not.toBe(before.build);
  });

  it('changing chunkSize changes build but not search', () => {
    const before = at({});
    const after = at({ chunkSize: 300 });
    expect(after.build).not.toBe(before.build);
    expect(after.search).toBe(before.search);
  });

  it('changing chunkOverlap changes build but not search', () => {
    const before = at({});
    const after = at({ chunkOverlap: 10 });
    expect(after.build).not.toBe(before.build);
    expect(after.search).toBe(before.search);
  });

  it('changing a section type rule changes build but not search', () => {
    const before = at({});
    const changedPattern = at({ sectionTypes: [{ pattern: '^інше', type: 'page' }, baseSettings.sectionTypes![1]!] });
    const changedType = at({ sectionTypes: [{ ...baseSettings.sectionTypes![0]!, type: 'news' }, baseSettings.sectionTypes![1]!] });
    for (const after of [changedPattern, changedType]) {
      expect(after.build).not.toBe(before.build);
      expect(after.search).toBe(before.search);
    }
  });

  it('reordering section types changes build but not search, because the first matching rule wins', () => {
    const before = at({});
    const reordered = at({ sectionTypes: [...baseSettings.sectionTypes!].reverse() });
    expect(reordered.build).not.toBe(before.build);
    expect(reordered.search).toBe(before.search);
  });

  it('no section types and an empty list give the same contract', () => {
    expect(at({ sectionTypes: undefined })).toEqual(at({ sectionTypes: [] }));
  });

  it('settings of zero size do not throw and still yield well-formed fingerprints', () => {
    const contract = at({ chunkSize: 0, chunkOverlap: 0, sectionTypes: [] });
    expect(contract.build).toMatch(/^v\d+-[0-9a-f]{16}$/);
    expect(contract.build).not.toBe(at({}).build);
  });
});

describe('lexical tokenizer and chunker in the fingerprints', () => {
  afterEach(() => {
    vi.doUnmock('../../src/rag/sparse.js');
    vi.resetModules();
  });

  // Loads index-contract afresh with sparse.js replaced by the real module plus overrides.
  async function loadWithTokenizer(override: Record<string, unknown>) {
    vi.resetModules();
    vi.doMock('../../src/rag/sparse.js', async () => {
      const actual = await vi.importActual<typeof import('../../src/rag/sparse.js')>('../../src/rag/sparse.js');
      return { ...actual, SPARSE_TOKENIZER: { ...actual.SPARSE_TOKENIZER, ...override } };
    });
    const sparse = await import('../../src/rag/sparse.js');
    const contract = await import('../../src/knowledge/index-contract.js');
    return { sparse, contract };
  }

  it('a fresh module instance with the real tokenizer gives the same fingerprints (no hidden state)', async () => {
    const real = indexContract(baseSettings);
    const { contract } = await loadWithTokenizer({});
    expect(contract.indexContract(baseSettings)).toEqual(real);
  });

  it('a bumped tokenizer version changes search and build fingerprints', async () => {
    const real = indexContract(baseSettings);
    const { sparse, contract } = await loadWithTokenizer({ version: SPARSE_TOKENIZER.version + 1 });
    // Proves the mock is in effect; otherwise the assertions below would compare two real contracts.
    expect(sparse.SPARSE_TOKENIZER.version).toBe(SPARSE_TOKENIZER.version + 1);
    const changed = contract.indexContract(baseSettings);
    expect(changed.search).not.toBe(real.search);
    expect(changed.build).not.toBe(real.build);
  });

  it('an extra stop word changes the search fingerprint', async () => {
    const real = indexContract(baseSettings);
    const { sparse, contract } = await loadWithTokenizer({ stopWords: [...SPARSE_TOKENIZER.stopWords, 'додаток'] });
    expect(sparse.SPARSE_TOKENIZER.stopWords).toContain('додаток');
    expect(contract.indexContract(baseSettings).search).not.toBe(real.search);
  });

  it('a changed ending list changes the search fingerprint', async () => {
    const real = indexContract(baseSettings);
    const { contract } = await loadWithTokenizer({ endings: [...SPARSE_TOKENIZER.endings, 'ство'] });
    expect(contract.indexContract(baseSettings).search).not.toBe(real.search);
  });

  // That a changed build parameter changes the fingerprint is covered above; this checks that the
  // chunker's own version is one of those parameters.
  it('the build params record CHUNKER_VERSION', () => {
    const build = indexContract(baseSettings).params.build as { chunking: { chunker: number } };
    expect(build.chunking.chunker).toBe(CHUNKER_VERSION);
  });
});

describe('describeContractDrift', () => {
  it('returns no warnings when every chunk matches the contract', () => {
    expect(describeContractDrift('c', { total: 10, unstamped: 0, otherSearch: 0, otherBuild: 0 })).toEqual([]);
  });

  it('warns about the embedding or tokenizer when chunks were built under another search contract', () => {
    const warnings = describeContractDrift('minoru', { total: 10, unstamped: 0, otherSearch: 3, otherBuild: 3 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/embedding|tokenizer/);
    expect(warnings[0]).toContain('3 of 10');
    expect(warnings[0]).toContain('"minoru"');
  });

  it('warns about chunking only when chunks differ in build but not in search', () => {
    const warnings = describeContractDrift('c', { total: 10, unstamped: 0, otherSearch: 0, otherBuild: 4 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/chunking/);
    expect(warnings[0]).not.toMatch(/embedding/);
    expect(warnings[0]).toContain('4 of 10');
  });

  it('counts only the build-only chunks in the chunking warning when both kinds are present', () => {
    const warnings = describeContractDrift('c', { total: 10, unstamped: 0, otherSearch: 3, otherBuild: 5 });
    expect(warnings).toHaveLength(2);
    expect(warnings.find((w) => /chunking/.test(w))).toContain('2 of 10');
    expect(warnings.find((w) => /embedding|tokenizer/.test(w))).toContain('3 of 10');
  });

  it('warns about unstamped chunks indexed before the contract was recorded', () => {
    const warnings = describeContractDrift('c', { total: 10, unstamped: 4, otherSearch: 0, otherBuild: 0 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('indexed before the index contract was recorded');
    expect(warnings[0]).toContain('4 of 10');
  });
});

describe('build collection names', () => {
  const date = new Date('2026-09-28T14:30:12Z');

  it('builds "<base>_<UTC timestamp>_<salt>" exactly', () => {
    expect(buildCollectionName('minoru_knowledge', date, '9f3a1c')).toBe('minoru_knowledge_20260928143012_9f3a1c');
  });

  it('recognises a generated name for the same base', () => {
    const name = buildCollectionName('minoru_knowledge', date, 'abc123');
    expect(isBuildCollectionName('minoru_knowledge', name)).toBe(true);
  });

  it('recognises legacy names without a salt', () => {
    expect(isBuildCollectionName('minoru_knowledge', 'minoru_knowledge_20260101120000')).toBe(true);
  });

  it('does not recognise other bases, the live name, short stamps, or malformed salts', () => {
    const rejected = [
      'other_knowledge_20260928143012_9f3a1c',
      'minoru_knowledge',
      'minoru_knowledge_live',
      'minoru_knowledge_2026',
      'minoru_knowledge_20260928143012_9F3A1C',
      'minoru_knowledge_20260928143012_9f3a1',
      'minoru_knowledge_20260928143012_9f3a1c_extra',
      'minoru_knowledge_20260928143012x',
    ];
    for (const name of rejected) expect(isBuildCollectionName('minoru_knowledge', name), name).toBe(false);
  });

  it('rejects a salt that is not exactly six lowercase hex digits', () => {
    for (const salt of ['xyz123', '9f3a1', '9f3a1c0', '9F3A1C', '']) {
      expect(() => buildCollectionName('minoru', date, salt), `salt "${salt}"`).toThrow(/salt/i);
    }
  });

});

describe('isChunkPayload', () => {
  const valid = {
    text: 'Текст розділу',
    title: 'Сторінка',
    source: '/page/',
    source_type: 'page',
    language: 'uk',
    chunk_index: 0,
    chunk_count: 1,
    document_id: 'page-1',
    updated_at: '2026-01-01T00:00:00Z',
    indexed_at: '2026-01-01T00:00:00Z',
    content_hash: 'h',
    ...contractStamp(indexContract(baseSettings)),
  };

  it('accepts a valid stored payload, with or without contract stamps', () => {
    expect(isChunkPayload(valid)).toBe(true);
    const { contract_search: _s, contract_build: _b, ...unstamped } = valid;
    expect(isChunkPayload(unstamped)).toBe(true);
  });

  it('rejects null, non-objects and arrays', () => {
    expect(isChunkPayload(null)).toBe(false);
    expect(isChunkPayload(undefined)).toBe(false);
    expect(isChunkPayload('text')).toBe(false);
    expect(isChunkPayload([valid])).toBe(false);
  });

  it('rejects a payload with a missing text', () => {
    const { text: _text, ...withoutText } = valid;
    expect(isChunkPayload(withoutText)).toBe(false);
  });

  it('rejects a numeric document_id, which the code compares as a string', () => {
    expect(isChunkPayload({ ...valid, document_id: 42 })).toBe(false);
  });

  it('rejects a chunk_index stored as a string', () => {
    expect(isChunkPayload({ ...valid, chunk_index: '0' })).toBe(false);
  });
});

describe('KnowledgeRepository.contractCounts', () => {
  const contract = indexContract(baseSettings);
  const other = indexContract({ ...baseSettings, chunkSize: 300 });
  const alien = indexContract({ ...baseSettings, embedding: { ...baseSettings.embedding, model: 'another/model' } });

  it('fixtures differ the way the scenarios below assume', () => {
    expect(other.search).toBe(contract.search);
    expect(other.build).not.toBe(contract.build);
    expect(alien.search).not.toBe(contract.search);
  });

  it('counts unstamped, other-search and other-build chunks from the stored stamps', async () => {
    const fake = fakeQdrant([
      ...Array.from({ length: 3 }, () => contractStamp(contract)), // current
      ...Array.from({ length: 2 }, () => contractStamp(other)), // same search, other chunking
      contractStamp(alien), // other search (and therefore other build)
      {}, // indexed before stamps existed
      {},
    ]);
    const counts = await repositoryOver(fake).contractCounts(contract);
    expect(counts).toEqual({ total: 8, unstamped: 2, otherSearch: 1, otherBuild: 3 });
  });

  it('feeds describeContractDrift with the right chunk numbers', async () => {
    const fake = fakeQdrant([
      ...Array.from({ length: 3 }, () => contractStamp(contract)),
      ...Array.from({ length: 2 }, () => contractStamp(other)),
      contractStamp(alien),
      {},
      {},
    ]);
    const warnings = describeContractDrift('c', await repositoryOver(fake).contractCounts(contract));
    expect(warnings).toHaveLength(3);
    expect(warnings.some((w) => w.includes('1 of 8') && /embedding|tokenizer/.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes('2 of 8') && /chunking/.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes('2 of 8') && /before the index contract/.test(w))).toBe(true);
  });

  it('reports zeros for an empty collection', async () => {
    const counts = await repositoryOver(fakeQdrant()).contractCounts(contract);
    expect(counts).toEqual({ total: 0, unstamped: 0, otherSearch: 0, otherBuild: 0 });
  });

  it('retries a transient Qdrant failure once and then succeeds', async () => {
    const fake = fakeQdrant([contractStamp(contract)]);
    let failures = 1;
    const flaky = {
      ...fake.client,
      count: async (collection: string, args: { filter?: Filter }) => {
        if (failures-- > 0) throw new Error('connect ECONNREFUSED 127.0.0.1:6333');
        return fake.client.count(collection, args);
      },
    };
    const repository = new KnowledgeRepository(flaky as never, 'test');
    expect(await repository.contractCounts(contract)).toEqual({ total: 1, unstamped: 0, otherSearch: 0, otherBuild: 0 });
  });

  it('does not retry a non-transient error and surfaces it', async () => {
    let calls = 0;
    const broken = {
      count: async () => {
        calls++;
        throw new Error('Bad Request: unknown field');
      },
    };
    const repository = new KnowledgeRepository(broken as never, 'test');
    await expect(repository.contractCounts(contract)).rejects.toThrow(/Bad Request/);
    // contractCounts issues four counts in parallel; none of them is retried.
    expect(calls).toBe(4);
  });
});

describe('KnowledgeRepository.search', () => {
  const good = {
    text: 'Декан приймає студентів щочетверга',
    title: 'Деканат',
    source: '/dean/',
    source_type: 'page',
    language: 'uk',
    chunk_index: 0,
    chunk_count: 1,
    document_id: 'dean',
    updated_at: '2026-01-01',
    indexed_at: '2026-01-01',
    content_hash: 'h',
  };

  it('drops hits whose payload fails isChunkPayload and keeps the good one', async () => {
    const fake = fakeQdrant([
      good,
      { ...good, document_id: 7 }, // numeric id
      { title: 'Без тексту', source: '/x/', source_type: 'page', language: 'uk', chunk_index: 0, document_id: 'x' },
      null,
    ]);
    const hits = await repositoryOver(fake).search([0, 0, 0, 1], 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.payload).toEqual(good);
    expect(hits[0]!.score).toBeCloseTo(0.9);
  });

  it('queries the dense vector with the payload requested', async () => {
    const fake = fakeQdrant([good]);
    await repositoryOver(fake).search([0, 0, 0, 1], 5);
    expect(fake.queries).toEqual([{ using: DENSE_VECTOR, with_payload: true }]);
  });

  it('returns nothing for an empty lexical vector without querying Qdrant', async () => {
    const fake = fakeQdrant([good]);
    expect(await repositoryOver(fake).searchLexical({ indices: [], values: [] }, 5)).toEqual([]);
    expect(fake.queries).toHaveLength(0);
  });
});

describe('KnowledgeRepository.documentStates', () => {
  const point = (document_id: unknown, content_hash?: string, chunk_count = 2) => ({
    document_id,
    ...(content_hash === undefined ? {} : { content_hash }),
    chunk_count,
  });

  it('reports one state per document, with mixed, hash and counts derived from its points', async () => {
    const fake = fakeQdrant([
      point('same', 'h1'),
      point('same', 'h1'),
      point('mixed', 'h1'),
      point('mixed', 'h2'),
      point('nohash', undefined, 1),
      point('nohash', undefined, 1),
      point('partial', 'h3'),
      point('partial', undefined),
      { content_hash: 'orphan', chunk_count: 1 }, // no document_id: skipped
    ]);
    const states = await repositoryOver(fake).documentStates();

    expect(states.size).toBe(4);
    expect(states.get('same')).toEqual({ contentHash: 'h1', mixed: false, chunkCount: 2, points: 2 });
    expect(states.get('mixed')!.mixed).toBe(true);
    expect(states.get('mixed')!.points).toBe(2);
    const nohash = states.get('nohash')!;
    expect(nohash.contentHash).toBeUndefined();
    expect(nohash.mixed).toBe(false);
    expect(nohash.points).toBe(2);
    expect(states.get('partial')!.mixed).toBe(true);
    expect(states.has(undefined as unknown as string)).toBe(false);
  });
});

describe('KnowledgeIndexer writes contract stamps', () => {
  it('stamps every chunk with the indexer search and build fingerprints, and with its content hash', async () => {
    const fake = fakeQdrant();
    const indexer = indexerOver(fake, 60, 10);
    const long = doc('long', longContent);
    await indexer.indexOne(long);

    const payloads = fake.points().map((p) => p.payload as Record<string, unknown>);
    expect(payloads.length).toBeGreaterThan(1);
    expect(indexer.contract).toEqual(indexContract({ embedding: { model: 'fake', dtype: 'q8' }, chunkSize: 60, chunkOverlap: 10 }));
    for (const payload of payloads) {
      expect(payload.contract_search).toBe(indexer.contract.search);
      expect(payload.contract_build).toBe(indexer.contract.build);
      expect(payload.content_hash).toBe(indexer.contentHash(long));
      expect(isChunkPayload(payload)).toBe(true);
    }
  });

  it('a re-index under a changed chunking replaces every chunk, so none keeps the old build stamp', async () => {
    const fake = fakeQdrant();
    const before = indexerOver(fake, 60, 10);
    await before.indexOne(doc('long', longContent));

    const after = indexerOver(fake, 120, 10);
    await after.indexOne(doc('long', longContent));

    expect(after.contract.search).toBe(before.contract.search);
    expect(after.contract.build).not.toBe(before.contract.build);
    const counts = await repositoryOver(fake).contractCounts(after.contract);
    expect(counts.total).toBe(fake.points().length);
    expect(counts.total).toBeGreaterThan(0);
    expect(counts).toMatchObject({ unstamped: 0, otherSearch: 0, otherBuild: 0 });
  });
});

describe('ocrCacheKey', () => {
  const data = new TextEncoder().encode('скан-документ 1');
  const options: OcrOptions = { languages: 'ukr+eng', maxPages: 20, scale: 2, cacheDir: 'unused' };
  it('version 1 keeps the legacy key: sha1 of the file and JSON of languages, scale and maxPages', () => {
    // Caches written before code versions existed are keyed this way and must stay readable.
    const legacy = '722c59d6582991f1663a4a3bb63c9ebcd0ee63bf';
    expect(ocrCacheKey(data, options)).toBe(legacy);
    expect(ocrCacheKey(data, options, 1)).toBe(legacy);
  });

  it('a different code version yields a different key, which includes the version', () => {
    const v1 = ocrCacheKey(data, options, 1);
    const v2 = ocrCacheKey(data, options, 2);
    expect(v2).not.toBe(v1);
    expect(v2).toBe('ce72e9068e650ee4a2b024aab915bda42a03b69d');
    expect(ocrCacheKey(data, options, 3)).not.toBe(v2);
  });

  it('a changed setting or a changed file yields a different key', () => {
    const key = ocrCacheKey(data, options);
    expect(ocrCacheKey(data, { ...options, maxPages: 40 })).not.toBe(key);
    expect(ocrCacheKey(data, { ...options, scale: 3 })).not.toBe(key);
    expect(ocrCacheKey(data, { ...options, languages: 'ukr' })).not.toBe(key);
    expect(ocrCacheKey(new TextEncoder().encode('скан-документ 2'), options)).not.toBe(key);
    // cacheDir is where the result is stored, not what it contains: it must not change the key.
    expect(ocrCacheKey(data, { ...options, cacheDir: 'elsewhere' })).toBe(key);
  });
});

// The four counts are separate requests; a write between them once could yield "-2 of N chunks".
describe('KnowledgeRepository.contractCounts under concurrent writes', () => {
  it('never reports negative drift when the counts disagree', async () => {
    const contract = indexContract({ embedding: { model: 'm', dtype: 'q8' }, chunkSize: 200, chunkOverlap: 20 });
    const client = {
      count: async (_name: string, { filter }: { filter?: { must?: Record<string, unknown>[] } }) => {
        const condition = filter?.must?.[0];
        if (!condition) return { count: 5 };
        if ('is_empty' in condition) return { count: 0 };
        return { count: condition.key === 'contract_search' ? 7 : 6 };
      },
    };
    const counts = await new KnowledgeRepository(client as never, 'c').contractCounts(contract);
    expect(counts).toEqual({ total: 5, unstamped: 0, otherSearch: 0, otherBuild: 0 });
  });
});
