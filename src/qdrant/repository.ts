import type { QdrantClient, Schemas } from '@qdrant/js-client-rest';
import {
  DENSE_VECTOR,
  isChunkPayload,
  PAYLOAD,
  SPARSE_VECTOR,
  type ContractCounts,
  type IndexContract,
  type StoredPayload,
} from '../knowledge/index-contract.js';
import type { ChunkPayload } from '../knowledge/types.js';
import type { SparseVector } from '../rag/sparse.js';

export interface KnowledgePoint {
  id: string;
  vector: { dense: number[]; sparse: SparseVector };
  payload: StoredPayload;
}

export interface DocumentState {
  /** Hash shared by the stored chunks; undefined when a chunk has none. */
  contentHash: string | undefined;
  /** Chunks carry different hashes: an update was interrupted, so the document must be re-indexed. */
  mixed: boolean;
  chunkCount: number;
  points: number;
}

export interface SearchHit {
  id: string | number;
  score: number;
  payload: ChunkPayload;
}

export interface SearchFilter {
  sourceTypes?: string[];
  language?: string;
  documentId?: string;
}

type Filter = Schemas['Filter'];

const TRANSIENT = /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|socket hang up|fetch failed|network|timeout/i;

/** A dropped connection or a restarting server should not turn into an error for the visitor. */
export async function retryOnce<T>(operation: () => Promise<T>, delayMs = 250): Promise<T> {
  try {
    return await operation();
  } catch (e) {
    if (!TRANSIENT.test((e as Error)?.message ?? '')) throw e;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return operation();
  }
}

function documentFilter(documentId: string): Filter {
  return { must: [{ key: PAYLOAD.documentId, match: { value: documentId } }] };
}

function toQdrantFilter(filter: SearchFilter | undefined): Filter | undefined {
  if (!filter) return undefined;
  const must: Schemas['Condition'][] = [];
  if (filter.sourceTypes?.length) must.push({ key: PAYLOAD.sourceType, match: { any: filter.sourceTypes } });
  if (filter.language) must.push({ key: PAYLOAD.language, match: { value: filter.language } });
  if (filter.documentId) must.push({ key: PAYLOAD.documentId, match: { value: filter.documentId } });
  return must.length ? { must } : undefined;
}

export class KnowledgeRepository {
  constructor(
    private readonly client: QdrantClient,
    readonly collection: string,
  ) {}

  /** Same client, another collection: used to fill a fresh index before it is published. */
  withCollection(collection: string): KnowledgeRepository {
    return new KnowledgeRepository(this.client, collection);
  }

  /**
   * Writes are retried like reads: point ids are deterministic, so re-sending a batch is harmless,
   * and a blip during a rebuild otherwise drops whole documents from the index it publishes.
   */
  async upsert(points: KnowledgePoint[], batchSize = 64): Promise<void> {
    const stored = points.map((p) => ({
      id: p.id,
      vector: { [DENSE_VECTOR]: p.vector.dense, [SPARSE_VECTOR]: p.vector.sparse },
      payload: p.payload,
    }));
    for (let i = 0; i < stored.length; i += batchSize) {
      const batch = stored.slice(i, i + batchSize);
      await retryOnce(() => this.client.upsert(this.collection, { wait: true, points: batch }));
    }
  }

  /** Removes chunks of a document left over from a previous version (different content hash). */
  async deleteStaleChunks(documentId: string, currentHash: string): Promise<void> {
    await retryOnce(() =>
      this.client.delete(this.collection, {
        wait: true,
        filter: {
          must: [{ key: PAYLOAD.documentId, match: { value: documentId } }],
          must_not: [{ key: PAYLOAD.contentHash, match: { value: currentHash } }],
        },
      }),
    );
  }

  async deleteDocument(documentId: string): Promise<number> {
    const points = await this.countPoints(documentId);
    if (points) await retryOnce(() => this.client.delete(this.collection, { wait: true, filter: documentFilter(documentId) }));
    return points;
  }

  /** Exact counting scans the collection, so pollable callers (health checks) ask for an estimate. */
  async countPoints(documentId?: string, options: { exact?: boolean } = {}): Promise<number> {
    return this.count(documentId ? documentFilter(documentId) : undefined, options.exact ?? true);
  }

  private async count(filter: Filter | undefined, exact = true): Promise<number> {
    const result = await retryOnce(() => this.client.count(this.collection, { exact, filter }));
    return result.count;
  }

  /** How many stored chunks were built under the given contract, another one, or none recorded. */
  async contractCounts(contract: IndexContract): Promise<ContractCounts> {
    const matching = (key: string, value: string) => this.count({ must: [{ key, match: { value } }] });
    const [total, unstamped, sameSearch, sameBuild] = await Promise.all([
      this.count(undefined),
      this.count({ must: [{ is_empty: { key: PAYLOAD.contractSearch } }] }),
      matching(PAYLOAD.contractSearch, contract.search),
      matching(PAYLOAD.contractBuild, contract.build),
    ]);
    // The counts are separate requests: a write landing between them must not produce a negative drift.
    const stamped = Math.max(0, total - unstamped);
    const other = (same: number) => Math.max(0, stamped - same);
    return { total, unstamped, otherSearch: other(sameSearch), otherBuild: Math.max(other(sameBuild), other(sameSearch)) };
  }

  async *scrollPayloads(fields: (keyof ChunkPayload)[]): AsyncGenerator<Partial<ChunkPayload>> {
    let offset: string | number | undefined;
    do {
      const page = await this.client.scroll(this.collection, {
        limit: 256,
        offset,
        with_payload: fields,
        with_vector: false,
      });
      for (const point of page.points) yield (point.payload ?? {}) as Partial<ChunkPayload>;
      const next = page.next_page_offset;
      offset = typeof next === 'string' || typeof next === 'number' ? next : undefined;
    } while (offset !== undefined);
  }

  /** Content hash and number of stored chunks per indexed document. */
  async documentStates(): Promise<Map<string, DocumentState>> {
    const states = new Map<string, DocumentState>();
    for await (const payload of this.scrollPayloads([PAYLOAD.documentId, PAYLOAD.contentHash, PAYLOAD.chunkCount])) {
      if (!payload.document_id) continue;
      const state = states.get(payload.document_id);
      if (!state) {
        states.set(payload.document_id, {
          contentHash: payload.content_hash,
          mixed: false,
          chunkCount: payload.chunk_count ?? 0,
          points: 1,
        });
      } else {
        state.points++;
        if (state.contentHash !== payload.content_hash) state.mixed = true;
      }
    }
    return states;
  }

  /** Semantic search over the dense vectors. */
  async search(dense: number[], limit: number, options: { filter?: SearchFilter } = {}): Promise<SearchHit[]> {
    return this.query({ query: dense, using: DENSE_VECTOR }, limit, options.filter);
  }

  /** Lexical (BM25) search: finds exact names, numbers and terms that embeddings miss. */
  async searchLexical(sparse: SparseVector, limit: number, options: { filter?: SearchFilter } = {}): Promise<SearchHit[]> {
    if (!sparse.indices.length) return [];
    return this.query({ query: sparse, using: SPARSE_VECTOR }, limit, options.filter);
  }

  private async query(request: object, limit: number, filter?: SearchFilter): Promise<SearchHit[]> {
    const result = await retryOnce(() =>
      this.client.query(this.collection, { ...request, limit, filter: toQdrantFilter(filter), with_payload: true }),
    );
    // A point written by something else (or by a much older version) is skipped, not passed on as
    // a chunk whose text or source is undefined.
    return result.points.flatMap((p) => (isChunkPayload(p.payload) ? [{ id: p.id, score: p.score, payload: p.payload }] : []));
  }
}
