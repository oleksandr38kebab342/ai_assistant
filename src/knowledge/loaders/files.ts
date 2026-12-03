import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import type { SourceConfig } from '../../config/knowledge.js';
import { toSitePath } from '../classifier.js';
import { markdownHeading } from '../cleaner.js';
import { parseHtml } from '../parser.js';
import { docxText, SUPPORTED_UPLOAD } from '../manual.js';
import { itemOrigin, type RawEvent, type RawItem } from '../pipeline.js';
import { SOURCE_TYPES, type SourceType } from '../types.js';
import { humanizeFileName, listFiles, missingDirectory, readPdf, type LoaderContext } from './common.js';

type FilesSource = Extract<SourceConfig, { type: 'files' }>;

const SUPPORTED = new Set(['.json', '.html', '.htm', ...SUPPORTED_UPLOAD]);

const jsonDocumentSchema = z.object({
  document_id: z.string().min(1).optional(),
  title: z.string().min(1),
  url: z.string().optional(),
  content: z.string().min(1),
  source_type: z.enum(SOURCE_TYPES).optional(),
  language: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  published_at: z.string().optional(),
  updated_at: z.string().optional(),
});

type DraftDocument = z.infer<typeof jsonDocumentSchema>;

function splitFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!] = kv[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: text.slice(match[0].length) };
}

function draftFromText(ext: string, text: string, fileName: string): DraftDocument {
  const { meta, body } = splitFrontMatter(text);
  let content = body;
  let title = meta.title;
  if (!title && (ext === '.md' || ext === '.markdown')) {
    const heading = markdownHeading(content);
    if (heading) {
      title = heading.title;
      content = content.replace(heading.line, '');
    }
  }
  const sourceType = meta.source_type as SourceType | undefined;
  return {
    document_id: meta.document_id ?? meta.id,
    title: title || humanizeFileName(fileName),
    url: meta.url,
    content,
    source_type: sourceType && (SOURCE_TYPES as readonly string[]).includes(sourceType) ? sourceType : undefined,
    language: meta.language,
    category: meta.category,
    tags: meta.tags
      ?.split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    published_at: meta.published_at,
    updated_at: meta.updated_at,
  };
}

/** A JSON, Markdown or text draft as the pipeline's input. Its address, when it has one, is its site path. */
function draftItem(draft: DraftDocument, fallbackId: string, origin: string): RawItem {
  const path = draft.url ? toSitePath(draft.url) : undefined;
  return {
    kind: 'item',
    origin,
    path,
    url: draft.url ?? '',
    body: { kind: 'text', title: draft.title, content: draft.content },
    documentId: draft.document_id ?? (path ? undefined : fallbackId),
    sourceType: draft.source_type,
    language: draft.language,
    category: draft.category,
    tags: draft.tags,
    publishedAt: draft.published_at,
    updatedAt: draft.updated_at,
  };
}

/** Local JSON / Markdown / TXT / HTML / PDF / DOCX files, read into the pipeline's input. */
export async function* fileItems(source: FilesSource, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const files = await listFiles(source.path, (name) => SUPPORTED.has(extname(name).toLowerCase()));
  if (!files) {
    yield* missingDirectory('files', source.path);
    return;
  }

  for (const { file, rel } of files) {
    const ext = extname(file).toLowerCase();
    const fallbackId = rel.slice(0, -ext.length);
    const events: RawEvent[] = [];
    try {
      if (ext === '.pdf') {
        const data = new Uint8Array(await readFile(file));
        const pdf = await readPdf(data, ctx.config.documents, ctx.config.documents.maxPages);
        events.push({
          kind: 'item',
          origin: itemOrigin('files', rel),
          url: '',
          body: { kind: 'text', title: pdf.title || humanizeFileName(file), content: pdf.content, pdf: { textPages: pdf.textPages } },
          documentId: fallbackId,
          tags: ['pdf'],
        });
      } else if (ext === '.docx') {
        const data = new Uint8Array(await readFile(file));
        events.push({
          kind: 'item',
          origin: itemOrigin('files', rel),
          url: '',
          body: { kind: 'text', title: humanizeFileName(file), content: docxText(data) },
          documentId: fallbackId,
        });
      } else {
        const text = await readFile(file, 'utf8');
        if (ext === '.json') {
          const raw: unknown = JSON.parse(text);
          const items = Array.isArray(raw) ? raw : [raw];
          items.forEach((item, i) => {
            const origin = itemOrigin('files', items.length > 1 ? `${rel}[${i}]` : rel);
            const parsed = jsonDocumentSchema.safeParse(item);
            if (!parsed.success) {
              events.push({ kind: 'skip', origin, reason: `invalid document: ${parsed.error.issues[0]?.message}` });
              return;
            }
            events.push(draftItem(parsed.data, items.length > 1 ? `${fallbackId}#${i}` : fallbackId, origin));
          });
        } else if (ext === '.html' || ext === '.htm') {
          const parsed = parseHtml(text, ctx.config.html);
          const path = toSitePath(parsed.canonicalUrl ?? `/${rel}`);
          events.push({ kind: 'item', origin: itemOrigin('files', rel), path, url: path, body: { kind: 'html', page: parsed } });
        } else {
          events.push(draftItem(draftFromText(ext, text, file), fallbackId, itemOrigin('files', rel)));
        }
      }
    } catch (e) {
      // The file is present but its content is missing from this run: it must not be pruned as deleted.
      events.push({ kind: 'failed', origin: itemOrigin('files', rel), error: (e as Error).message });
    }
    yield* events;
  }
}
