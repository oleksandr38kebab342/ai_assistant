import { createHash } from 'node:crypto';
import { SPARSE_TOKENIZER } from '../rag/sparse.js';
import type { ChunkPayload, SourceType } from './types.js';

/**
 * The index contract: everything the stored index and the code that queries it have to agree on.
 * A disagreement raises no error anywhere - old vectors simply keep being searched with new query
 * vectors and answers get worse - so every such setting is listed here, hashed into a fingerprint,
 * and stamped on every stored chunk. The server and "knowledge:stats" compare the stamps with the
 * running code and warn about chunks built under another contract.
 */

/**
 * Bump when the payload layout or the meaning of a payload field changes, or when code outside the
 * tables below changes what is embedded (embedding text, passage/query prefixes).
 */
export const CONTRACT_VERSION = 1;

/**
 * Bump when the chunker or the text it hands to the embedder changes, so that "update" re-indexes
 * every document. The lexical tokenizer has its own version in rag/sparse.ts.
 */
export const CHUNKER_VERSION = 11;

/** Flags section-type patterns are compiled with; part of the contract because they change matches. */
export const SECTION_PATTERN_FLAGS = 'iu';

/** Named vectors: semantic embedding and a lexical (BM25) one for hybrid search. */
export const DENSE_VECTOR = 'dense';
export const SPARSE_VECTOR = 'text';
export const DISTANCE = 'Cosine';
/** Query vectors carry flat weights, so the stored sparse vector must have Qdrant apply IDF. */
export const SPARSE_MODIFIER = SPARSE_TOKENIZER.idfModifier;

/** Payload fields the code filters or reads by name. Values are the stored keys. */
export const PAYLOAD = {
  text: 'text',
  title: 'title',
  source: 'source',
  sourceType: 'source_type',
  language: 'language',
  chunkIndex: 'chunk_index',
  chunkCount: 'chunk_count',
  documentId: 'document_id',
  indexedAt: 'indexed_at',
  contentHash: 'content_hash',
  contractSearch: 'contract_search',
  contractBuild: 'contract_build',
} as const satisfies Record<string, keyof StoredPayload>;

/**
 * Keyword indexes of a collection. "category" is written into every payload but no filter uses it,
 * so it gets no index. The contract stamps are counted at startup.
 */
export const KEYWORD_INDEXES = [
  PAYLOAD.documentId,
  PAYLOAD.sourceType,
  PAYLOAD.language,
  PAYLOAD.contentHash,
  PAYLOAD.contractSearch,
  PAYLOAD.contractBuild,
] as const;

/** Stamps written next to the chunk payload. Chunks indexed before contract versioning lack them. */
type ContractStamp = {
  /** Fingerprint of the settings queries depend on: embedding model, dtype, lexical tokenizer. */
  contract_search: string;
  /** Fingerprint of every setting that shapes stored chunks: the search part plus chunking. */
  contract_build: string;
};

export type StoredPayload = ChunkPayload & ContractStamp;

/** Settings that come from configuration rather than from code. */
export interface IndexSettings {
  embedding: { model: string; dtype: string };
  chunkSize: number;
  chunkOverlap: number;
  sectionTypes?: readonly { pattern: string; type: SourceType }[];
}

export interface IndexContract {
  search: string;
  build: string;
  /** Exactly what the fingerprints were computed from, for hashing documents against. */
  params: { search: object; build: object };
}

/**
 * JSON with object keys sorted at every level, so equal values always serialize the same way no
 * matter in which order a loader or a config file listed their keys. Array order is kept: it is
 * meaningful (the first matching section type wins). Undefined object fields are dropped, as in JSON.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const source = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((k) => [k, source[k]]));
  });
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Short, readable fingerprint: the contract version plus a hash of the canonical parameters. */
function fingerprint(params: object): string {
  return `v${CONTRACT_VERSION}-${sha256(canonicalJson(params)).slice(0, 16)}`;
}

export function indexContract(settings: IndexSettings): IndexContract {
  const search = {
    contract: CONTRACT_VERSION,
    embedding: { model: settings.embedding.model, dtype: settings.embedding.dtype },
    sparse: SPARSE_TOKENIZER,
    layout: { dense: DENSE_VECTOR, sparse: SPARSE_VECTOR, distance: DISTANCE },
  };
  const build = {
    search,
    chunking: { size: settings.chunkSize, overlap: settings.chunkOverlap, chunker: CHUNKER_VERSION },
    sectionTypes: (settings.sectionTypes ?? []).map(({ pattern, type }) => ({ pattern, type, flags: SECTION_PATTERN_FLAGS })),
  };
  return { search: fingerprint(search), build: fingerprint(build), params: { search, build } };
}

/**
 * Hash of everything that affects a document's stored chunks: its content and metadata and the
 * build contract. "update" skips a document whose stored hash matches, so a setting missing here
 * would leave old vectors in place while queries already use the new ones.
 */
export function documentHash(doc: unknown, contract: IndexContract): string {
  return sha256(canonicalJson({ doc, contract: contract.params.build }));
}

export function contractStamp(contract: IndexContract): ContractStamp {
  return { contract_search: contract.search, contract_build: contract.build };
}

/** How the stored chunks relate to the running code's contract. */
export interface ContractCounts {
  total: number;
  /** Chunks without stamps: indexed before the contract was recorded. */
  unstamped: number;
  /** Stamped chunks whose search fingerprint differs: queries and vectors disagree. */
  otherSearch: number;
  /** Stamped chunks whose build fingerprint differs (includes otherSearch). */
  otherBuild: number;
}

/** Warnings for chunks built under another contract; empty when the index matches the code. */
export function describeContractDrift(collection: string, counts: ContractCounts): string[] {
  const { total, unstamped, otherSearch, otherBuild } = counts;
  const warnings: string[] = [];
  if (otherSearch) {
    warnings.push(
      `${otherSearch} of ${total} chunks in "${collection}" were embedded with a different embedding model, ` +
        'precision or lexical tokenizer than this code queries with, so search quality is degraded. ' +
        'Run "npm run knowledge:update" to re-embed them.',
    );
  }
  const otherChunking = otherBuild - otherSearch;
  if (otherChunking > 0) {
    warnings.push(
      `${otherChunking} of ${total} chunks in "${collection}" were cut with other chunking settings or section ` +
        'types; "npm run knowledge:update" re-indexes them.',
    );
  }
  if (unstamped) {
    warnings.push(
      `${unstamped} of ${total} chunks in "${collection}" were indexed before the index contract was recorded, ` +
        'so they cannot be checked against this code. "npm run knowledge:update" re-embeds and stamps them.',
    );
  }
  return warnings;
}

/** Whether a stored payload has the fields search results are built from. */
export function isChunkPayload(value: unknown): value is ChunkPayload {
  if (value === null || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p[PAYLOAD.text] === 'string' &&
    typeof p[PAYLOAD.title] === 'string' &&
    typeof p[PAYLOAD.source] === 'string' &&
    typeof p[PAYLOAD.sourceType] === 'string' &&
    typeof p[PAYLOAD.documentId] === 'string' &&
    typeof p[PAYLOAD.chunkIndex] === 'number'
  );
}

/**
 * Build collections: "<base>_<14-digit UTC timestamp>_<6 hex salt>", e.g.
 * "minoru_knowledge_20260928143012_9f3a1c". The timestamp is only accurate to the second, so the
 * salt keeps two builds started in the same second apart. Builds made before the salt existed have
 * none and are still recognised, so that leftovers of old runs can be cleaned up.
 */
const BUILD_STAMP_DIGITS = 14;
const BUILD_SALT_HEX = 6;
const BUILD_SUFFIX = new RegExp(`^[0-9]{${BUILD_STAMP_DIGITS}}(_[0-9a-f]{${BUILD_SALT_HEX}})?$`);

export function buildCollectionName(base: string, now: Date, salt: string): string {
  if (!new RegExp(`^[0-9a-f]{${BUILD_SALT_HEX}}$`).test(salt)) throw new Error(`Build salt must be ${BUILD_SALT_HEX} hex digits: "${salt}"`);
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, BUILD_STAMP_DIGITS);
  return `${base}_${stamp}_${salt}`;
}

export function isBuildCollectionName(base: string, name: string): boolean {
  return name.startsWith(`${base}_`) && BUILD_SUFFIX.test(name.slice(base.length + 1));
}
