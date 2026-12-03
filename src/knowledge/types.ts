export const SOURCE_TYPES = [
  'manual',
  'course',
  'service',
  'faq',
  'article',
  'news',
  'page',
  'teacher',
  'rules',
  'price',
  'contact',
  'other',
] as const;

export type SourceType = (typeof SOURCE_TYPES)[number];

/** Unified internal document format produced by every loader. */
export interface KnowledgeDocument {
  document_id: string;
  title: string;
  /** Site-relative path (e.g. "/pro-instytut/kontakty/") or absolute URL. */
  url: string;
  /** Cleaned text in light Markdown: "#" headings, "- " list items, "a | b" table rows. */
  content: string;
  source_type: SourceType;
  language: string;
  category?: string;
  tags?: string[];
  published_at?: string;
  updated_at?: string;
}

export interface SkippedSource {
  source: string;
  reason: string;
}

export interface LoadResult {
  documents: KnowledgeDocument[];
  skipped: SkippedSource[];
  warnings: string[];
  /**
   * Reasons a source could not be read in full (directory missing, site unreachable, ...).
   * While this is non-empty an absent document does not mean it was removed from the site, so
   * pruning the index is unsafe.
   */
  incomplete: string[];
}

export interface Chunk {
  index: number;
  text: string;
  tokens: number;
  /** Nearest heading the chunk belongs to, if any. */
  section?: string;
}

// A type alias (not an interface) so it is assignable to Qdrant's Record<string, unknown> payload.
export type ChunkPayload = {
  text: string;
  title: string;
  source: string;
  source_type: SourceType;
  language: string;
  chunk_index: number;
  chunk_count: number;
  document_id: string;
  /** First substantial line of the document (not a table row, not the title): says what the whole document is about (level, year, scope). */
  document_summary?: string;
  updated_at: string;
  indexed_at: string;
  content_hash: string;
  section?: string;
  category?: string;
  tags?: string[];
  published_at?: string;
}
