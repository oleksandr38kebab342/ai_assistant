import type { QdrantClient } from '@qdrant/js-client-rest';
import type { Embedder } from '../rag/embedding.js';
import { createBuildCollection, ensureCollection, promoteCollection, removeStaleBuilds } from '../qdrant/collection.js';
import { chunkPointId } from '../qdrant/ids.js';
import type { KnowledgePoint, KnowledgeRepository } from '../qdrant/repository.js';
import { sparseVector } from '../rag/sparse.js';
import { chunkText } from './chunker.js';
import {
  contractStamp,
  documentHash,
  indexContract,
  SECTION_PATTERN_FLAGS,
  type IndexContract,
  type StoredPayload,
} from './index-contract.js';
import type { Chunk, KnowledgeDocument, SourceType } from './types.js';

/**
 * A partially loaded source makes its documents look deleted, so one run may prune only a small
 * share of the index. Below DELETE_GUARD_MIN_DOCUMENTS documents a percentage says nothing, and the guard is off.
 */
const DELETE_GUARD_MIN_DOCUMENTS = 20;
const DELETE_GUARD_MAX_RATIO = 0.2;

/**
 * Per-document failures are tolerated while indexing, so a full rebuild could otherwise publish an
 * index that is missing most of the corpus - or all of it, when the embedding backend is down.
 * Above this share of failures the build is discarded and the previous index keeps serving.
 */
const REBUILD_MAX_FAILED_RATIO = 0.2;

interface UpdateOptions {
  /**
   * Prune documents that are indexed but absent from the sources. Pass false when a source did not
   * load completely: an absent document then means "not loaded", not "removed from the site".
   */
  allowDeletions?: boolean;
}

interface IndexerOptions {
  client: QdrantClient;
  repository: KnowledgeRepository;
  embedder: Embedder;
  chunkSize: number;
  chunkOverlap: number;
  /** Chunks whose section heading matches take this type instead of their document's. */
  sectionTypes?: { pattern: string; type: SourceType }[];
  log?: (message: string) => void;
}

export interface IndexStats {
  documents: number;
  chunks: number;
  embedded: number;
  indexed: number;
  errors: number;
  created: number;
  changed: number;
  unchanged: number;
  deleted: number;
  /** Documents absent from the sources that were kept because pruning looked unsafe. */
  deletionsSkipped: number;
  failures: { documentId: string; error: string }[];
  durationMs: number;
}

function emptyStats(): IndexStats {
  return {
    documents: 0, chunks: 0, embedded: 0, indexed: 0, errors: 0,
    created: 0, changed: 0, unchanged: 0, deleted: 0, deletionsSkipped: 0, failures: [], durationMs: 0,
  };
}

/** Splits documents into chunks sized for the embedding model. */
export class DocumentChunker {
  constructor(
    private readonly embedder: Embedder,
    private readonly chunkSize: number,
    private readonly chunkOverlap: number,
    private readonly startsOwnChunk?: (heading: string) => boolean,
  ) {}

  /** Chunk budget that still fits into the embedding model together with the title and prefix. */
  budget(doc: KnowledgeDocument): number {
    const reserved = this.embedder.passageOverhead + this.embedder.countTokens(doc.title) + 1;
    return Math.max(this.chunkOverlap + 32, Math.min(this.chunkSize, this.embedder.maxTokens - reserved));
  }

  chunk(doc: KnowledgeDocument): Chunk[] {
    const budget = this.budget(doc);
    return chunkText(doc.content, {
      chunkSize: budget,
      tableChunkSize: Math.min(budget, 220),
      overlap: Math.min(this.chunkOverlap, Math.floor(budget / 3)),
      countTokens: (text) => this.embedder.countTokens(text),
      startsOwnChunk: this.startsOwnChunk,
    });
  }

  /** Text that is embedded for a chunk: the title gives context to chunks from the middle of a page. */
  embeddingText(doc: KnowledgeDocument, chunk: Chunk): string {
    return `${doc.title}\n${chunk.text}`;
  }
}

export class KnowledgeIndexer {
  private readonly log: (message: string) => void;
  private readonly chunker: DocumentChunker;
  private readonly sectionTypes: { pattern: RegExp; type: SourceType }[];
  /** Contract the chunks written by this indexer are built under and stamped with. */
  readonly contract: IndexContract;

  constructor(private readonly options: IndexerOptions) {
    this.log = options.log ?? (() => {});
    this.contract = indexContract({
      embedding: { model: options.embedder.model, dtype: options.embedder.dtype },
      chunkSize: options.chunkSize,
      chunkOverlap: options.chunkOverlap,
      sectionTypes: options.sectionTypes,
    });
    this.sectionTypes = (options.sectionTypes ?? []).map((rule) => ({ pattern: new RegExp(rule.pattern, SECTION_PATTERN_FLAGS), type: rule.type }));
    const typed = (heading: string) => this.sectionTypes.some((rule) => rule.pattern.test(heading));
    this.chunker = new DocumentChunker(options.embedder, options.chunkSize, options.chunkOverlap, typed);
  }

  private chunkType(doc: KnowledgeDocument, chunk: Chunk): SourceType {
    const section = chunk.section;
    return (section && this.sectionTypes.find((rule) => rule.pattern.test(section))?.type) || doc.source_type;
  }

  /**
   * Index one document into the live collection, replacing any older version of it. Used by the
   * admin panel to add a record or upload at runtime without a full re-index. It never touches
   * other documents, so it is safe against the collection the server is serving.
   */
  async indexOne(doc: KnowledgeDocument): Promise<void> {
    const stats = emptyStats();
    const ok = await this.indexDocument(this.options.repository, doc, new Date().toISOString(), stats, true, this.contentHash(doc));
    if (!ok) throw new Error(stats.failures[0]?.error ?? `failed to index ${doc.document_id}`);
  }

  /** Remove one document (all its chunks) from the live collection. */
  async removeDocument(documentId: string): Promise<number> {
    return this.options.repository.deleteDocument(documentId);
  }

  /** Hash of the document and the build contract; see documentHash in index-contract.ts. */
  contentHash(doc: KnowledgeDocument): string {
    return documentHash(doc, this.contract);
  }

  /**
   * Full re-index. The index is built in a new collection and published under the configured name
   * only once it is complete, so a crash partway through leaves the previous index serving rather
   * than a half-filled one, and there is no window where the name does not resolve.
   */
  async indexAll(documents: KnowledgeDocument[]): Promise<IndexStats> {
    if (!documents.length) throw new Error('No documents loaded: refusing to wipe the collection.');
    const started = Date.now();
    const { client, repository, embedder } = this.options;
    const abandoned = await removeStaleBuilds(client, repository.collection);
    for (const name of abandoned) this.log(`  removed abandoned build collection ${name}`);
    const target = await createBuildCollection(client, repository.collection, embedder.dimension);
    this.log(`  building ${target}`);
    const building = repository.withCollection(target);

    const stats = emptyStats();
    stats.documents = documents.length;
    const indexedAt = new Date().toISOString();
    try {
      for (const [i, doc] of documents.entries()) {
        // A fresh collection cannot hold chunks of an older version.
        if (await this.indexDocument(building, doc, indexedAt, stats, false)) stats.created++;
        this.progress(i + 1, documents.length);
      }
      const failedRatio = stats.errors / stats.documents;
      if (!stats.indexed || failedRatio > REBUILD_MAX_FAILED_RATIO) {
        throw new Error(
          `${stats.errors} of ${stats.documents} documents failed to index and only ${stats.indexed} chunks were ` +
            `written; discarding the build and keeping the previous index`,
        );
      }
      await promoteCollection(client, repository.collection, target);
      this.log(`  published ${target} as "${repository.collection}"`);
    } catch (e) {
      await client.deleteCollection(target).catch(() => {});
      throw e;
    }
    stats.durationMs = Date.now() - started;
    return stats;
  }

  /** Incremental update: indexes new and changed documents, removes deleted ones. */
  async update(documents: KnowledgeDocument[], options: UpdateOptions = {}): Promise<IndexStats> {
    if (!documents.length) throw new Error('No documents loaded: refusing to delete every indexed document.');
    const started = Date.now();
    const { client, repository, embedder } = this.options;
    await ensureCollection(client, repository.collection, embedder.dimension);

    const stats = emptyStats();
    stats.documents = documents.length;
    const states = await repository.documentStates();
    const indexedAt = new Date().toISOString();

    for (const [i, doc] of documents.entries()) {
      const state = states.get(doc.document_id);
      const hash = this.contentHash(doc);
      if (state && !state.mixed && state.contentHash === hash && state.points === state.chunkCount) {
        stats.unchanged++;
      } else {
        const ok = await this.indexDocument(repository, doc, indexedAt, stats, Boolean(state), hash);
        if (ok) {
          if (state) stats.changed++;
          else stats.created++;
          this.log(`  ${state ? 'changed' : 'new'}: ${doc.document_id}`);
        }
      }
      this.progress(i + 1, documents.length);
    }

    const current = new Set(documents.map((d) => d.document_id));
    const stale = [...states.keys()].filter((id) => !current.has(id));
    if (stale.length) {
      const ratio = stale.length / states.size;
      if (options.allowDeletions === false) {
        stats.deletionsSkipped = stale.length;
        this.log(`  kept ${stale.length} document(s) missing from the sources: a source did not load completely`);
      } else if (states.size >= DELETE_GUARD_MIN_DOCUMENTS && ratio > DELETE_GUARD_MAX_RATIO) {
        stats.deletionsSkipped = stale.length;
        this.log(
          `  kept ${stale.length} of ${states.size} documents missing from the sources ` +
            `(${Math.round(ratio * 100)}% exceeds the ${Math.round(DELETE_GUARD_MAX_RATIO * 100)}% limit)`,
        );
      } else {
        for (const documentId of stale) {
          await repository.deleteDocument(documentId);
          stats.deleted++;
          this.log(`  deleted: ${documentId}`);
        }
      }
    }
    stats.durationMs = Date.now() - started;
    return stats;
  }

  private async indexDocument(
    /** Collection being filled: the live one for an update, the pending build for a full re-index. */
    repository: KnowledgeRepository,
    doc: KnowledgeDocument,
    indexedAt: string,
    stats: IndexStats,
    /** Whether an older version of this document may still be stored. */
    prune: boolean,
    hash = this.contentHash(doc),
  ): Promise<boolean> {
    const { embedder } = this.options;
    try {
      const chunks = this.chunker.chunk(doc);
      stats.chunks += chunks.length;
      const vectors = await embedder.embedPassages(chunks.map((c) => this.chunker.embeddingText(doc, c)));
      stats.embedded += vectors.length;

      const points: KnowledgePoint[] = chunks.map((chunk, i) => ({
        id: chunkPointId(doc.document_id, chunk.index),
        vector: { dense: vectors[i]!, sparse: sparseVector(this.chunker.embeddingText(doc, chunk)) },
        payload: this.payload(doc, chunk, chunks.length, hash, indexedAt),
      }));
      // Upsert first, then prune: the document never disappears from search while it is updated.
      await repository.upsert(points);
      if (prune) await repository.deleteStaleChunks(doc.document_id, hash);
      stats.indexed += points.length;
      return true;
    } catch (e) {
      stats.errors++;
      stats.failures.push({ documentId: doc.document_id, error: (e as Error).message });
      this.log(`  error: ${doc.document_id}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Opening line of a document. A chunk from page 20 of a price table says nothing about the
   * level or year it covers; that is written once, in the document header.
   */
  private summary(doc: KnowledgeDocument): string | undefined {
    const first = doc.content
      .split('\n')
      .map((line) => line.replace(/^#{1,6}\s*/, '').trim())
      .find((line) => line.length > 30 && !line.includes(' | '));
    if (!first) return undefined;
    const summary = first.slice(0, 160);
    return summary.toLowerCase() === doc.title.toLowerCase() ? undefined : summary;
  }

  private payload(doc: KnowledgeDocument, chunk: Chunk, chunkCount: number, hash: string, indexedAt: string): StoredPayload {
    const payload: StoredPayload = {
      text: chunk.text,
      title: doc.title,
      source: doc.url,
      source_type: this.chunkType(doc, chunk),
      language: doc.language,
      chunk_index: chunk.index,
      chunk_count: chunkCount,
      document_id: doc.document_id,
      updated_at: doc.updated_at ?? indexedAt,
      indexed_at: indexedAt,
      content_hash: hash,
      ...contractStamp(this.contract),
    };
    const summary = this.summary(doc);
    if (summary) payload.document_summary = summary;
    if (chunk.section) payload.section = chunk.section;
    if (doc.category) payload.category = doc.category;
    if (doc.tags?.length) payload.tags = doc.tags;
    if (doc.published_at) payload.published_at = doc.published_at;
    return payload;
  }

  private progress(done: number, total: number): void {
    if (done === total || done % 25 === 0) this.log(`  ${done}/${total} documents`);
  }
}

interface CollectionStats {
  collection: string;
  documents: number;
  chunks: number;
  vectors: number;
  languages: Record<string, number>;
  sourceTypes: Record<string, number>;
  lastIndexedAt?: string;
}

export async function collectStats(client: QdrantClient, repository: KnowledgeRepository): Promise<CollectionStats> {
  const info = await client.getCollection(repository.collection);
  const documents = new Set<string>();
  const languages: Record<string, number> = {};
  const sourceTypes: Record<string, number> = {};
  let chunks = 0;
  let lastIndexedAt: string | undefined;

  for await (const p of repository.scrollPayloads(['document_id', 'language', 'source_type', 'indexed_at'])) {
    chunks++;
    if (p.document_id) documents.add(p.document_id);
    if (p.language) languages[p.language] = (languages[p.language] ?? 0) + 1;
    if (p.source_type) sourceTypes[p.source_type] = (sourceTypes[p.source_type] ?? 0) + 1;
    if (p.indexed_at && (!lastIndexedAt || p.indexed_at > lastIndexedAt)) lastIndexedAt = p.indexed_at;
  }
  return {
    collection: repository.collection,
    documents: documents.size,
    chunks,
    vectors: info.points_count ?? chunks,
    languages,
    sourceTypes,
    lastIndexedAt,
  };
}


