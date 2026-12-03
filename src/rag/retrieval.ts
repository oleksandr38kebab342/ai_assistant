import type { SourceType } from '../knowledge/types.js';
import type { KnowledgeRepository, SearchFilter, SearchHit } from '../qdrant/repository.js';
import type { Embedder } from './embedding.js';
import type { WeightedQuery } from './queries.js';
import type { Reranker } from './reranker.js';
import { sparseVector, terms } from './sparse.js';

/**
 * A query with a single content word is usually a name ("рябий", "хто такий Рябий"). The
 * embedding of one word carries its dictionary sense - "рябий" means "speckled" - so semantic
 * search returns nothing related, and with the usual weights its confident ranks bury the exact
 * lexical match: none of the top five chunks for "рябий" named the person. Lexical search decides
 * such queries instead. Two words were too many: "Де знаходиться інститут?" and "Скільки кафедр в
 * інституті?" are ordinary questions, and both lost their answer when lexical search took over.
 */
const SHORT_QUERY_TERMS = 1;
const SHORT_QUERY_SPARSE_WEIGHT = 2;
/** Candidates fetched from Qdrant per requested result, before de-duplication. */
const CANDIDATE_FACTOR = 6;
/** Word-set similarity above which two chunks are treated as duplicates. */
const DUPLICATE_THRESHOLD = 0.85;

export interface RetrievedChunk {
  id: string;
  /** Best cosine similarity among the dense searches that found the chunk; undefined when only the lexical search found it. */
  dense?: number;
  /** Best BM25 score among the lexical searches that found the chunk; undefined when only the dense search found it. Not comparable with `dense`. */
  lexical?: number;
  /** Cross-encoder relevance, present when reranking is enabled. */
  rerankScore?: number;
  text: string;
  title: string;
  source: string;
  sourceType: SourceType;
  documentId: string;
  chunkIndex: number;
  documentSummary?: string;
  publishedAt?: string;
  tags?: string[];
}

interface RetrievalOptions {
  topK: number;
  /** At most this many chunks from one document, so one long document cannot crowd out the rest. */
  maxPerDocument: number;
  /** "hybrid" fuses semantic and lexical search; "dense" is semantic only. */
  mode?: 'hybrid' | 'dense';
  /** Weight of the lexical list in rank fusion (semantic search has weight 1). */
  sparseWeight?: number;
  /**
   * Penalty for chunks of very long documents (0 = off). A 50-page report mentions everything,
   * so its chunks match generic questions better than the short page that actually answers them.
   */
  longDocumentPenalty?: number;
  /**
   * Bonus for recently published documents (0 = off). The site keeps old pages next to the news
   * that supersede them, and a question about who holds a role or what a rule says now should not
   * be answered from the older of two matching documents.
   */
  recencyWeight?: number;
  /**
   * Weight of the rank component in fusion (0 = pure score fusion). Score fusion alone punishes a
   * chunk that only one of the two searches found: normalized against its own list it lands near
   * the bottom, while a chunk topping the other list scores ~1. Reciprocal rank gives each list's
   * leaders a floor that does not depend on the other list.
   */
  rrfWeight?: number;
  /** Rank offset in the reciprocal-rank term; larger values flatten the curve. */
  rrfK?: number;
  /** Age at which the recency bonus is halved. */
  recencyHalfLifeDays?: number;
  /** Cross-encoder that re-scores the best candidates; omitted = no reranking. */
  reranker?: Reranker;
  /** How many fused candidates the reranker re-scores. */
  rerankCandidates?: number;
}

interface RetrievalResult {
  chunks: RetrievedChunk[];
  embeddingMs: number;
  searchMs: number;
}

function toChunk(hit: SearchHit): RetrievedChunk {
  const p = hit.payload;
  return {
    id: String(hit.id),
    text: p.text,
    title: p.title,
    source: p.source,
    sourceType: p.source_type,
    documentId: p.document_id,
    chunkIndex: p.chunk_index,
    documentSummary: p.document_summary,
    publishedAt: p.published_at,
    tags: p.tags,
  };
}

/**
 * 1 for something published today, 0.5 at one half-life, approaching 0 for old documents; 0 when
 * the document carries no publication date at all.
 */
export function freshness(publishedAt: string | undefined, now: number, halfLifeDays: number): number {
  if (!publishedAt) return 0;
  const published = Date.parse(publishedAt);
  if (Number.isNaN(published)) return 0;
  const ageDays = Math.max(0, (now - published) / 86_400_000);
  return 2 ** (-ageDays / halfLifeDays);
}

function wordSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/\p{L}{3,}|\d+/gu) ?? []);
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common / (a.size + b.size - common);
}

export class Retriever {
  constructor(
    private readonly embedder: Embedder,
    private readonly repository: KnowledgeRepository,
    private readonly options: RetrievalOptions,
  ) {}

  /**
   * Whether any word of the queries occurs anywhere in the indexed site data (one lexical search per
   * query, the top hit only). Stop words never count: the sparse vector leaves them out.
   */
  async hasLexicalMatch(queries: string[]): Promise<boolean> {
    for (const text of queries) {
      const hits = await this.repository.searchLexical(sparseVector(text, { query: true }), 1);
      if (hits.length) return true;
    }
    return false;
  }

  /**
   * Semantic search for one or more query variants (e.g. the question alone and the question
   * together with the previous one). Results are merged, de-duplicated and diversified.
   */
  async retrieve(
    input: (string | WeightedQuery)[],
    overrides: { topK?: number; filter?: SearchFilter; maxPerDocument?: number } = {},
  ): Promise<RetrievalResult> {
    const queries: WeightedQuery[] = input.map((q) => (typeof q === 'string' ? { text: q, weight: 1 } : q));
    const topK = overrides.topK ?? this.options.topK;
    const limit = topK * CANDIDATE_FACTOR;

    const hybrid = this.options.mode !== 'dense';
    const sparseWeight = this.options.sparseWeight ?? 0.5;

    const t0 = performance.now();
    const vectors = await Promise.all(queries.map((q) => this.embedder.embedQuery(q.text)));
    const t1 = performance.now();
    const lists: { hits: SearchHit[]; weight: number; kind: 'dense' | 'lexical' }[] = [];
    await Promise.all([
      ...vectors.map(async (vector, i) => {
        const hits = await this.repository.search(vector, limit, { filter: overrides.filter });
        lists.push({ hits, weight: queries[i]!.weight, kind: 'dense' });
      }),
      ...(hybrid
        ? queries.map(async (query) => {
            const hits = await this.repository.searchLexical(sparseVector(query.text, { query: true }), limit, { filter: overrides.filter });
            const short = terms(query.text).length <= SHORT_QUERY_TERMS;
            lists.push({ hits, weight: (short ? Math.max(sparseWeight, SHORT_QUERY_SPARSE_WEIGHT) : sparseWeight) * query.weight, kind: 'lexical' });
          })
        : []),
    ]);
    const t2 = performance.now();

    const candidates = await this.rerank(queries.at(-1)!.text, this.fuse(lists));
    const perDocument = overrides.maxPerDocument ?? this.options.maxPerDocument;
    return { chunks: this.select(candidates, topK, perDocument), embeddingMs: t1 - t0, searchMs: t2 - t1 };
  }

  /**
   * Re-scores the best candidates with a cross-encoder, which reads the question and the chunk
   * together and therefore recognises the page that actually answers it.
   */
  private async rerank(query: string, candidates: RetrievedChunk[]): Promise<RetrievedChunk[]> {
    const { reranker, rerankCandidates = 15 } = this.options;
    if (!reranker || candidates.length < 2) return candidates;

    const head = candidates.slice(0, rerankCandidates);
    const scores = await reranker.score(
      query,
      head.map((chunk) => ({ text: `${chunk.title}\n${chunk.text}` })),
    );
    const reranked = head
      .map((chunk, i) => ({ ...chunk, rerankScore: scores[i]! }))
      .sort((a, b) => b.rerankScore - a.rerankScore);
    return [...reranked, ...candidates.slice(rerankCandidates)];
  }

  /**
   * Fuses result lists by their scores, each list normalized to [0, 1] first, because cosine
   * similarities and BM25 scores are not comparable. Rank-based fusion alone (RRF) was measurably
   * worse here: the gaps between neighbouring ranks are so small that a single noisy lexical hit
   * wins. A rank term is only added on top, weighted by rrfWeight.
   */
  private fuse(lists: { hits: SearchHit[]; weight: number; kind: 'dense' | 'lexical' }[]): RetrievedChunk[] {
    const relevance = new Map<string, number>();
    const dense = new Map<string, number>();
    const lexical = new Map<string, number>();
    const chunkCounts = new Map<string, number>();
    const chunks = new Map<string, RetrievedChunk>();
    const rrfWeight = this.options.rrfWeight ?? 0;
    const rrfK = this.options.rrfK ?? 60;
    for (const { hits, weight, kind } of lists) {
      const scores = hits.map((h) => h.score);
      const min = Math.min(...scores);
      const range = Math.max(...scores) - min || 1;
      for (const [rank, hit] of hits.entries()) {
        const chunk = toChunk(hit);
        chunks.set(chunk.id, chunks.get(chunk.id) ?? chunk);
        chunkCounts.set(chunk.id, hit.payload.chunk_count || 1);
        const byRank = rrfWeight > 0 ? (rrfWeight * weight) / (rrfK + rank + 1) : 0;
        relevance.set(chunk.id, (relevance.get(chunk.id) ?? 0) + (weight * (hit.score - min)) / range + byRank);
        // Each kind keeps its own best raw score; ordering uses the fused relevance above.
        const best = kind === 'dense' ? dense : lexical;
        best.set(chunk.id, Math.max(best.get(chunk.id) ?? hit.score, hit.score));
      }
    }
    const penalty = this.options.longDocumentPenalty ?? 0;
    if (penalty > 0) {
      for (const [id, score] of relevance) {
        const chunkCount = chunkCounts.get(id) ?? 1;
        relevance.set(id, score / (1 + penalty * Math.log(chunkCount)));
      }
    }
    const recency = this.options.recencyWeight ?? 0;
    if (recency > 0) {
      const halfLife = this.options.recencyHalfLifeDays ?? 365;
      const now = Date.now();
      for (const [id, score] of relevance) {
        // Only dated documents can earn the bonus; undated ones keep their score rather than lose it.
        relevance.set(id, score * (1 + recency * freshness(chunks.get(id)?.publishedAt, now, halfLife)));
      }
    }
    return [...chunks.values()]
      .map((chunk) => {
        const d = dense.get(chunk.id);
        const l = lexical.get(chunk.id);
        return { ...chunk, ...(d !== undefined ? { dense: d } : {}), ...(l !== undefined ? { lexical: l } : {}) };
      })
      .sort((a, b) => relevance.get(b.id)! - relevance.get(a.id)!);
  }

  private select(candidates: RetrievedChunk[], topK: number, maxPerDocument: number): RetrievedChunk[] {
    const selected: { chunk: RetrievedChunk; words: Set<string> }[] = [];
    const perDocument = new Map<string, number>();

    for (const chunk of candidates) {
      if (selected.length >= topK) break;
      if ((perDocument.get(chunk.documentId) ?? 0) >= maxPerDocument) continue;
      const words = wordSet(chunk.text);
      if (selected.some((s) => similarity(s.words, words) >= DUPLICATE_THRESHOLD)) continue;
      selected.push({ chunk, words });
      perDocument.set(chunk.documentId, (perDocument.get(chunk.documentId) ?? 0) + 1);
    }
    return selected.map((s) => s.chunk);
  }
}
