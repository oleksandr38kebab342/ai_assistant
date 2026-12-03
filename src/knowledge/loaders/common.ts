import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { DocumentsConfig, KnowledgeConfig } from '../../config/knowledge.js';
import type { SecretReader } from '../../config/secrets.js';
import type { UrlClassifier } from '../classifier.js';
import { normalizeInline } from '../cleaner.js';
import type { ParsedHtml } from '../parser.js';
import { extractPdfText, type PdfText } from '../pdf.js';
import type { SourceEvent } from '../pipeline.js';
import type { LinkedDocuments } from './linked-documents.js';

export interface LoaderContext {
  config: KnowledgeConfig;
  classifier: UrlClassifier;
  /** Collects PDF links from pages; loaded after all sources. */
  documents?: LinkedDocuments;
  /**
   * Reads the secrets that `env:` values name (connection strings, API headers). The loaders do not
   * read process.env; left out, every `env:` value is reported as not set.
   */
  secrets?: SecretReader;
}

/** Registers PDF links of a page unless the page itself is excluded from the index. */
export function collectDocumentLinks(parsed: ParsedHtml, pageUrl: string, path: string, ctx: LoaderContext): void {
  if (!ctx.documents || ctx.classifier.isExcluded(path)) return;
  for (const link of parsed.links) ctx.documents.add(link.href, link.text, pageUrl, path);
}

/** A local file of a source: its absolute path and its path inside the source root, with "/" separators. */
interface LocalFile {
  file: string;
  rel: string;
}

/** How a source lists its directory. */
interface ListOptions {
  /** Read subdirectories too (default true). */
  recursive?: boolean;
  /** Include names starting with "." (default false). */
  hidden?: boolean;
  /**
   * Include every entry that is not a directory, symbolic links among them (default false: regular
   * files only). An entry that then cannot be read is a read error, and the source stays incomplete.
   */
  links?: boolean;
}

/** Entries of a directory that `accept` takes by name, sorted. `undefined` when the directory does not exist. */
export async function listFiles(dir: string, accept: (name: string) => boolean, options: ListOptions = {}): Promise<LocalFile[] | undefined> {
  const { recursive = true, hidden = false, links = false } = options;
  const root = resolve(dir);
  if (!existsSync(root)) return undefined;
  return (await readdir(root, { recursive, withFileTypes: true }))
    .filter((entry) => (links ? !entry.isDirectory() : entry.isFile()) && (hidden || !entry.name.startsWith('.')) && accept(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => ({ file, rel: relative(root, file).split(sep).join('/') }));
}

/** A configured source directory that is missing: nothing of the source was read, so nothing may be pruned. */
export function missingDirectory(label: string, dir: string): SourceEvent[] {
  const root = resolve(dir);
  return [
    { kind: 'warning', message: `${label}: directory not found: ${root}` },
    { kind: 'incomplete', reason: `${label} ${root}: directory not found` },
  ];
}

/** "nakaz-pro_vstup.pdf" -> "nakaz pro vstup". */
export function humanizeFileName(path: string): string {
  return normalizeInline(basename(path).replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' '));
}

/** Text of a PDF, read with OCR when the documents config enables it and the file has no text layer. */
export function readPdf(data: Uint8Array, documents: Pick<DocumentsConfig, 'ocr'>, maxPages: number): Promise<PdfText> {
  return extractPdfText(data, maxPages, documents.ocr.enabled ? documents.ocr : undefined);
}
