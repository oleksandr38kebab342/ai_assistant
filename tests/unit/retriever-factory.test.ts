import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import type { KnowledgeRepository, SearchHit } from '../../src/qdrant/repository.js';
import type { Embedder } from '../../src/rag/embedding.js';
import { createRetriever } from '../../src/rag/factory.js';

const hit = (id: string, score: number): SearchHit => ({
  id,
  score,
  payload: {
    text: `сторінка ${id}`, title: id, source: `/${id}/`, source_type: 'page', language: 'uk', chunk_index: 0,
    chunk_count: 1, document_id: id, updated_at: '', indexed_at: '', content_hash: '',
  },
});

const embedder = { embedQuery: async () => [1] } as unknown as Embedder;
// Twelve semantic hits, one per document, and one page only the lexical search finds.
const repository = {
  search: async () => Array.from({ length: 12 }, (_, i) => hit(`dense-${i}`, 0.9 - i * 0.01)),
  searchLexical: async () => [hit('lexical-only', 9), hit('dense-11', 1)],
} as unknown as KnowledgeRepository;

const ids = async (retriever: ReturnType<typeof createRetriever>) =>
  (await retriever.retrieve(['питання'])).chunks.map((c) => c.id);

describe('createRetriever', () => {
  it('without overrides returns TOP_K results and searches hybrid, as env says', async () => {
    const found = await ids(createRetriever(parseEnv({}), embedder, repository));
    expect(found).toHaveLength(5);
    expect(found).toContain('lexical-only');
  });

  it('the overrides win over env values', async () => {
    const env = parseEnv({ TOP_K: '9', RETRIEVAL_MODE: 'hybrid' });
    const found = await ids(createRetriever(env, embedder, repository, undefined, { topK: 3, mode: 'dense' }));
    expect(found).toHaveLength(3);
    expect(found).not.toContain('lexical-only');
  });
});
