import type { Env } from '../config/env.js';
import type { KnowledgeRepository } from '../qdrant/repository.js';
import type { Embedder } from './embedding.js';
import { Reranker } from './reranker.js';
import { Retriever } from './retrieval.js';

/** Loads the reranker when one is configured; the models are large, so it is optional. */
export async function createReranker(env: Env, log?: (message: string) => void): Promise<Reranker | undefined> {
  if (!env.RERANK_MODEL) return undefined;
  const started = Date.now();
  const reranker = await Reranker.create({
    model: env.RERANK_MODEL,
    dtype: env.RERANK_DTYPE,
    cacheDir: env.MODELS_CACHE_DIR,
    batchSize: env.RERANK_BATCH_SIZE,
  });
  log?.(`Reranker ${env.RERANK_MODEL} (${env.RERANK_DTYPE}) loaded in ${Date.now() - started} ms`);
  return reranker;
}

interface RetrieverOverrides {
  topK?: number;
  mode?: 'hybrid' | 'dense';
}

export function createRetriever(
  env: Env,
  embedder: Embedder,
  repository: KnowledgeRepository,
  reranker?: Reranker,
  overrides: RetrieverOverrides = {},
): Retriever {
  return new Retriever(embedder, repository, {
    topK: overrides.topK ?? env.TOP_K,
    maxPerDocument: env.MAX_CHUNKS_PER_DOCUMENT,
    mode: overrides.mode ?? env.RETRIEVAL_MODE,
    sparseWeight: env.HYBRID_SPARSE_WEIGHT,
    longDocumentPenalty: env.LONG_DOCUMENT_PENALTY,
    rrfWeight: env.RRF_WEIGHT,
    rrfK: env.RRF_K,
    recencyWeight: env.RECENCY_WEIGHT,
    recencyHalfLifeDays: env.RECENCY_HALF_LIFE_DAYS,
    reranker,
    rerankCandidates: env.RERANK_CANDIDATES,
  });
}
