import { getDocumentProxy, getMeta } from 'unpdf';
import { normalizeInline, normalizeText } from './cleaner.js';
import { ocrPdf, type OcrOptions } from './ocr.js';

export interface PdfText {
  title?: string;
  content: string;
  pages: number;
  /** Pages that have a text layer (0 for scanned documents). */
  textPages: number;
}

export interface Item {
  str: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
}

interface Line {
  text: string;
  y: number;
  fontSize: number;
  /** Line with large horizontal gaps between items, i.e. a table row. */
  isRow: boolean;
}

type PdfProxy = Awaited<ReturnType<typeof getDocumentProxy>>;

const PAGE_NUMBER = /^(?:стор(?:інка)?\.?|page|с\.)?\s*[-–—]?\s*\d{1,4}\s*[-–—]?\s*(?:(?:з|із|of|\/)\s*\d{1,4})?$/i;
const JUNK_TITLE = /^(?:microsoft\s+(?:word|excel|powerpoint)\b|untitled|document\d*|документ\d*|без назви|презентация|presentation\d*)/i;

async function pageItems(pdf: PdfProxy, pageNumber: number): Promise<Item[]> {
  const page = await pdf.getPage(pageNumber);
  try {
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const [a = 0, b = 0, , , x = 0, y = 0] = item.transform as number[];
      items.push({ str: item.str, x, y, width: item.width, fontSize: Math.hypot(a, b) || item.height || 10 });
    }
    return items;
  } finally {
    page.cleanup();
  }
}

/** Groups text items into visual lines; PDF y grows upwards, so lines go from high y to low. */
function groupIntoLines(items: Item[]): Item[][] {
  const sorted = [...items].sort((p, q) => q.y - p.y || p.x - q.x);
  const groups: Item[][] = [];
  for (const item of sorted) {
    const group = groups.at(-1);
    if (group && Math.abs(group[0]!.y - item.y) <= Math.max(2, group[0]!.fontSize * 0.4)) group.push(item);
    else groups.push([item]);
  }
  for (const group of groups) group.sort((p, q) => p.x - q.x);
  return groups;
}

const COLUMN_BUCKET = 6;

/**
 * Column starts of a page: x positions where a gap between words repeats on many lines.
 * Without them table cells of neighbouring columns ("44 000" and "37 200") merge into one value.
 */
export function detectColumns(lines: Item[][]): number[] {
  const votes = new Map<number, number>();
  for (const line of lines) {
    const seen = new Set<number>();
    for (let i = 1; i < line.length; i++) {
      const prev = line[i - 1]!;
      const item = line[i]!;
      if (item.x - (prev.x + prev.width) < prev.fontSize * 0.8) continue;
      const bucket = Math.round(item.x / COLUMN_BUCKET);
      if (!seen.has(bucket)) {
        seen.add(bucket);
        votes.set(bucket, (votes.get(bucket) ?? 0) + 1);
      }
    }
  }
  const minLines = Math.max(3, Math.ceil(lines.length * 0.08));
  return [...votes.entries()]
    .filter(([, count]) => count >= minLines)
    .map(([bucket]) => bucket * COLUMN_BUCKET)
    .sort((a, b) => a - b);
}

function renderLine(group: Item[], columns: number[]): Line {
  let text = group[0]!.str;
  let isRow = false;
  for (let i = 1; i < group.length; i++) {
    const prev = group[i - 1]!;
    const item = group[i]!;
    const gap = item.x - (prev.x + prev.width);
    const charWidth = prev.width / Math.max(1, prev.str.length);
    const startsColumn = gap > 1 && columns.some((c) => Math.abs(item.x - c) <= COLUMN_BUCKET);
    if (startsColumn || gap > Math.max(charWidth * 4, prev.fontSize * 1.5)) {
      text += ' | ';
      isRow = true;
    } else if (gap > charWidth * 0.25 && !/\s$/.test(text) && !/^\s/.test(item.str)) {
      text += ' ';
    }
    text += item.str;
  }
  return { text: normalizeInline(text), y: group[0]!.y, fontSize: group[0]!.fontSize, isRow };
}

function buildLines(items: Item[]): Line[] {
  const groups = groupIntoLines(items);
  const columns = detectColumns(groups);
  return groups.map((group) => renderLine(group, columns));
}

/** Drops page numbers and running headers/footers repeated on at least half of the pages. */
function removeRepeatedLines(pages: Line[][]): Line[][] {
  const key = (text: string) => text.toLowerCase().replace(/\d+/g, '#');
  const counts = new Map<string, number>();
  if (pages.length >= 3) {
    for (const lines of pages) {
      for (const k of new Set(lines.filter((l) => l.text.length <= 120).map((l) => key(l.text)))) {
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  return pages.map((lines) =>
    lines.filter((l) => l.text && !PAGE_NUMBER.test(l.text) && (counts.get(key(l.text)) ?? 0) < threshold),
  );
}

/**
 * A short standalone line in capitals is how these PDFs open a section: "ГЕОГРАФІЧНИЙ ФАКУЛЬТЕТ" in a
 * university-wide price table, "ЗАГАЛЬНІ ПОЛОЖЕННЯ" in a regulation. Rendered as a heading, the
 * chunker repeats it in every chunk of that section, so a row from page 12 still says whose it is.
 */
function isSectionTitle(line: Line): boolean {
  if (line.isRow || line.text.length > 160) return false;
  const letters = line.text.replace(/[^\p{L}]/gu, '');
  return letters.length >= 8 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

/** Joins wrapped lines into paragraphs; table rows stay one per line. */
function renderPage(lines: Line[]): string {
  let out = '';
  let prev: Line | undefined;
  for (const line of lines) {
    if (isSectionTitle(line)) {
      out += `${out ? '\n\n' : ''}## ${line.text}`;
      // Nothing is glued onto a heading: the next line always starts its own block.
      prev = { ...line, isRow: true };
      continue;
    }
    if (!prev) {
      out = line.text;
    } else if (line.isRow || prev.isRow) {
      out += `\n${prev.isRow && line.isRow ? '' : '\n'}${line.text}`;
    } else if (prev.y - line.y > Math.max(prev.fontSize, line.fontSize) * 1.8) {
      out += `\n\n${line.text}`;
    } else if (/\p{L}-$/u.test(prev.text) && /^\p{Ll}/u.test(line.text)) {
      // hyphenated line break: keep the hyphen, it may be part of a compound word
      out += line.text;
    } else {
      out += ` ${line.text}`;
    }
    prev = line;
  }
  return out;
}

function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const title = normalizeInline(value);
  if (title.length < 4 || JUNK_TITLE.test(title) || /\.(docx?|pdf|xlsx?|pptx?)$/i.test(title)) return undefined;
  return title;
}

/** Extracts readable text from a PDF, reconstructing lines, paragraphs and table rows. */
export async function extractPdfText(data: Uint8Array, maxPages: number, ocr?: OcrOptions): Promise<PdfText> {
  const pdf = await getDocumentProxy(new Uint8Array(data), { verbosity: 0 });
  try {
    const meta = await getMeta(pdf).catch(() => undefined);
    const pageCount = Math.min(pdf.numPages, maxPages);
    const pages: Line[][] = [];
    for (let n = 1; n <= pageCount; n++) pages.push(buildLines(await pageItems(pdf, n)));

    const cleaned = removeRepeatedLines(pages);
    const textPages = pages.filter((lines) => lines.length > 0).length;
    let content = normalizeText(cleaned.map(renderPage).filter(Boolean).join('\n\n'));

    // A scanned document has images instead of a text layer: read it with OCR.
    if (ocr && !textPages) content = await ocrPdf(data, pdf.numPages, ocr);

    return { title: cleanTitle(meta?.info?.Title), content, pages: pdf.numPages, textPages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}
