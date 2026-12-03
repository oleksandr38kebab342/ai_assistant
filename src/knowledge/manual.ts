import { extname } from 'node:path';
import AdmZip from 'adm-zip';
import { UrlClassifier } from './classifier.js';
import { markdownHeading } from './cleaner.js';
import { extractPdfText } from './pdf.js';
import { itemOrigin, processItem, type RawItem } from './pipeline.js';
import type { OcrOptions } from './ocr.js';
import type { KnowledgeDocument } from './types.js';

/**
 * A record the administrator enters by hand through the admin panel: a question (several phrasings)
 * and the ready answer to show when it is asked. Stored as JSON under <manualDir>/records/, indexed
 * with source_type "manual", and treated as authoritative in retrieval.
 */
export interface ManualRecord {
  id: string;
  title: string;
  questions: string[];
  answer: string;
  source_label?: string;
  valid_from?: string;
  valid_until?: string;
  created_at?: string;
}

/** On-disk names of the manual knowledge directories under <manualDir>. */
export const MANUAL_DIRS = { records: 'records', uploads: 'uploads', links: 'links' } as const;

const MANUAL_PREFIX = 'manual/';
// The singular "upload" and "link" below are part of the index contract: they are in the indexed
// document ids. Do not rename them to match the directory names (uploads/, links/).
const MANUAL_FILE_PREFIX = 'manual/upload/';
const MANUAL_LINK_PREFIX = 'manual/link/';
export const SUPPORTED_UPLOAD = new Set(['.pdf', '.txt', '.md', '.markdown', '.docx']);

/**
 * An important external page the admin pointed at. Its text is fetched once and snapshotted here,
 * so the index does not depend on the external site being up (and does not re-fetch on rebuild).
 * JS-rendered pages yield little text and are rejected when added.
 */
export interface ManualLink {
  id: string;
  url: string;
  title: string;
  content: string;
  added_at?: string;
}

export function linkDocumentId(id: string): string {
  return MANUAL_LINK_PREFIX + id;
}

/** Document id of a record, derived from its id; the admin panel removes a record by this id. */
export function recordDocumentId(id: string): string {
  return MANUAL_PREFIX + id;
}

const UNTIL_TAG = 'until:';

/** Today as YYYY-MM-DD; ISO date strings compare correctly as plain strings. */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A record whose valid_until date is before `on` is expired. */
export function isExpired(validUntil: string | undefined, on = today()): boolean {
  if (!validUntil) return false;
  const date = validUntil.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date < on : false;
}

export function expiryFromTags(tags: string[] | undefined): string | undefined {
  return tags?.find((t) => t.startsWith(UNTIL_TAG))?.slice(UNTIL_TAG.length);
}

/**
 * The pipeline's input for a record. The loader gives the origin of the file; here it is the
 * record's id. The questions go into the body too, not just the answer, so the record is found by
 * the way people phrase the question; the answer follows and is what the model reads.
 */
export function manualRecordItem(rec: ManualRecord): RawItem {
  const questions = rec.questions.map((q) => q.trim()).filter(Boolean);
  const content = `${[rec.title, ...questions].filter(Boolean).join('\n')}\n\n${rec.answer.trim()}`;
  return {
    kind: 'item',
    origin: itemOrigin('manual', `${MANUAL_DIRS.records}/${rec.id}`),
    body: { kind: 'record', title: rec.title, content },
    url: '',
    documentId: recordDocumentId(rec.id),
    sourceType: 'manual',
    // The expiry travels in a tag so retrieval can drop a record that lapsed after it was indexed.
    tags: [
      'manual',
      ...(rec.source_label ? [`label:${rec.source_label}`] : []),
      ...(rec.valid_until ? [`${UNTIL_TAG}${rec.valid_until.slice(0, 10)}`] : []),
    ],
    updatedAt: rec.created_at,
  };
}

export function manualLinkItem(rec: ManualLink): RawItem {
  return {
    kind: 'item',
    origin: itemOrigin('manual', `${MANUAL_DIRS.links}/${rec.id}`),
    body: { kind: 'record', title: rec.title || rec.url, content: `${rec.title}\n\n${rec.content}` },
    url: rec.url,
    documentId: linkDocumentId(rec.id),
    sourceType: 'manual',
    tags: ['manual', 'link'],
    updatedAt: rec.added_at,
  };
}

/** Word (.docx) is a zip of XML: its paragraphs as plain text, one per line. */
export function docxText(data: Uint8Array): string {
  const zip = new AdmZip(Buffer.from(data));
  const xml = zip.getEntry('word/document.xml')?.getData().toString('utf8') ?? '';
  // Each <w:t> holds a run of text; paragraphs end at </w:p>.
  return xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"');
}

/** Plain text of an uploaded file, by extension. Word (.docx) is a zip of XML. */
export async function extractUploadText(
  fileName: string,
  data: Uint8Array,
  opts: { maxPages: number; ocr?: OcrOptions },
): Promise<{ title: string; content: string }> {
  const ext = extname(fileName).toLowerCase();
  const base = fileName.replace(/\.[^.]+$/, '');
  if (ext === '.pdf') {
    const pdf = await extractPdfText(data, opts.maxPages, opts.ocr);
    return { title: pdf.title || base, content: pdf.content };
  }
  if (ext === '.docx') {
    return { title: base, content: docxText(data) };
  }
  // .txt / .md
  const text = Buffer.from(data).toString('utf8');
  return { title: markdownHeading(text)?.title ?? base, content: text };
}

export function uploadDocumentId(fileName: string): string {
  return MANUAL_FILE_PREFIX + fileName.replace(/\.[^.]+$/, '');
}

/** An uploaded file as the pipeline's input: its text, and its id from the file name. */
export async function manualUploadItem(
  fileName: string,
  data: Uint8Array,
  opts: { maxPages: number; ocr?: OcrOptions },
): Promise<RawItem> {
  const { title, content } = await extractUploadText(fileName, data, opts);
  return {
    kind: 'item',
    origin: itemOrigin('manual', `${MANUAL_DIRS.uploads}/${fileName}`),
    body: { kind: 'text', title, content },
    url: '',
    documentId: uploadDocumentId(fileName),
    sourceType: 'manual',
    tags: ['manual', 'upload'],
  };
}

/**
 * One manual item as a document, for the admin panel's live add. It goes through the same pipeline
 * as a full index run, with the rules that apply to curated text: no minimum length, no hub tag,
 * no site rules. The language is the site's, so it is required.
 */
function curated(item: RawItem, language: string): KnowledgeDocument {
  const outcome = processItem(item, {
    config: { minContentChars: 0, defaultLanguage: language, hubPages: [] },
    classifier: new UrlClassifier([], [], 'manual'),
  });
  if (outcome.kind === 'skipped') throw new Error(`${outcome.skipped.source}: ${outcome.skipped.reason}`);
  return outcome.document;
}

export function manualRecordToDocument(rec: ManualRecord, language: string): KnowledgeDocument {
  return curated(manualRecordItem(rec), language);
}

export function manualLinkToDocument(rec: ManualLink, language: string): KnowledgeDocument {
  return curated(manualLinkItem(rec), language);
}

/** An uploaded file as one document, source_type "manual". */
export async function manualFileToDocument(
  fileName: string,
  data: Uint8Array,
  opts: { maxPages: number; ocr?: OcrOptions; language: string },
): Promise<KnowledgeDocument> {
  const item = await manualUploadItem(fileName, data, { maxPages: opts.maxPages, ocr: opts.ocr });
  return curated(item, opts.language);
}
