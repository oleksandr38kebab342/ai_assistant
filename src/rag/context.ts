import type { RetrievedChunk } from './retrieval.js';

interface BuiltContext {
  /** Context block for the prompt; empty when nothing was found. */
  text: string;
  /** Chunks that fit into the token budget, in prompt order. */
  used: RetrievedChunk[];
  tokens: number;
}

// Retrieved text is data, never markup: it must not be able to close the context block.
const DELIMITER_TAG = /<\s*\/?\s*(context|document|system|instructions?)\b[^>]*>/gi;

// Repeated until nothing changes: removing the inner tag of "<</context>/context>" assembles a new one.
function sanitize(text: string): string {
  let previous: string;
  do {
    previous = text;
    text = text.replace(DELIMITER_TAG, '');
  } while (text !== previous);
  return text;
}

function formatDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function renderChunk(chunk: RetrievedChunk, n: number): string {
  const attributes = [`n="${n}"`, `title="${sanitize(chunk.title).replace(/"/g, "'")}"`];
  // Only a hand-typed Q&A record is a verified answer. Uploaded files and especially pages fetched
  // from an external link are admin-chosen but not hand-written, so they are NOT marked verified or
  // treated as authoritative — otherwise injected text on an external page would inherit that trust.
  const typedRecord = chunk.sourceType === 'manual' && !chunk.tags?.some((t) => t === 'link' || t === 'upload');
  if (typedRecord) attributes.push('verified="true"');
  if (chunk.documentSummary) attributes.push(`about="${sanitize(chunk.documentSummary).replace(/"/g, "'")}"`);
  const date = formatDate(chunk.publishedAt);
  if (date) attributes.push(`published="${date}"`);
  if (chunk.tags?.includes('pdf')) attributes.push('format="pdf"');
  return `<document ${attributes.join(' ')}>\n${sanitize(chunk.text)}\n</document>`;
}

/** Builds the context block from the most relevant chunks within a token budget. */
export function buildContext(chunks: RetrievedChunk[], maxTokens: number, countTokens: (text: string) => number): BuiltContext {
  const parts: string[] = [];
  const used: RetrievedChunk[] = [];
  let tokens = 0;
  for (const chunk of chunks) {
    const part = renderChunk(chunk, used.length + 1);
    const partTokens = countTokens(part);
    if (tokens + partTokens > maxTokens) {
      if (used.length) break;
      continue;
    }
    parts.push(part);
    used.push(chunk);
    tokens += partTokens;
  }
  return { text: parts.length ? `<context>\n${parts.join('\n\n')}\n</context>` : '', used, tokens };
}
