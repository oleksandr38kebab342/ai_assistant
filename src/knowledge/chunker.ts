import type { Chunk } from './types.js';

export type TokenCounter = (text: string) => number;

interface ChunkerOptions {
  /** Max tokens per chunk (including repeated heading lines). */
  chunkSize: number;
  /**
   * Smaller budget for documents that are mostly tables: in a 30-page price table one big chunk
   * covers dozens of specialities, and the row a user asks about is lost among its neighbours.
   */
  tableChunkSize?: number;
  /** Tokens of trailing text repeated at the start of the next chunk of the same section. */
  overlap: number;
  countTokens: TokenCounter;
  /**
   * Sections that must start a chunk of their own: their chunks are typed apart from the rest of
   * the page (see sectionTypes), so no chunk may carry text from both sides of the boundary.
   */
  startsOwnChunk?: (heading: string) => boolean;
}

type BlockKind = 'heading' | 'paragraph' | 'list' | 'row';

interface Block {
  kind: BlockKind;
  text: string;
  level?: number;
}

interface Section {
  id: number;
  /** Heading lines from the top-level heading down to this section ("## A", "### B"). */
  path: string[];
  heading?: string;
  blocks: Block[];
}

interface Unit {
  kind: BlockKind;
  text: string;
  tokens: number;
  sectionId: number;
  section?: string;
  /** True for a piece of a split block that continues the previous piece. */
  continuation: boolean;
}

/**
 * Header row of a table: several cells, no long numbers. Prices and years live in data rows,
 * so a row without them is the row that names the columns ("Назва | Денна | Заочна").
 */
// A long number or an amount written with a thousands space ("36 850"): such a row is data.
const DATA_ROW = /\d{4,}|(?:^|[^\d,.])\d{1,3} \d{3}(?!\d)/;

/**
 * A PDF table often spreads its header over several lines ("… | Термін навчання" / "Денна | Заочна")
 * and then opens a section per faculty. Repeating only the first line left continuation chunks with
 * bare numbers, which the model labelled itself ("мінімум/максимум"). Several lines are taken only in
 * that shape - header rows followed closely by a heading - so a plain table keeps its one-row header.
 */
function tableHeaderOf(blocks: Block[]): string | undefined {
  const start = blocks.findIndex((b) => b.kind === 'row');
  const first = blocks[start];
  if (!first || first.text.split('|').length < 3 || DATA_ROW.test(first.text)) return undefined;

  const nextHeading = blocks.findIndex((b, i) => i > start && b.kind === 'heading');
  if (nextHeading < 0 || nextHeading - start > 8) return first.text;
  const lines: string[] = [];
  for (const block of blocks.slice(start, nextHeading)) {
    if (block.kind === 'row' && DATA_ROW.test(block.text)) break;
    // Short captions between header rows carry the unit ("року навчання, грн.").
    if (block.kind === 'row' || block.text.length <= 60) lines.push(block.text);
  }
  return lines.join('\n');
}

const HEADING_LINE = /^(#{1,6})\s+(.+)$/;
const LIST_LINE = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/;
const TABLE_SEPARATOR = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

/** Parses light Markdown (as produced by the HTML parser) into structural blocks. */
export function parseBlocks(content: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  const close = () => {
    if (current) blocks.push(current);
    current = null;
  };

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      close();
      continue;
    }
    const heading = HEADING_LINE.exec(trimmed);
    if (heading) {
      close();
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      continue;
    }
    if (TABLE_SEPARATOR.test(trimmed)) continue;
    if (LIST_LINE.test(line)) {
      close();
      current = { kind: 'list', text: line };
      continue;
    }
    if (trimmed.includes(' | ') || /^\|.*\|$/.test(trimmed)) {
      close();
      blocks.push({ kind: 'row', text: trimmed });
      continue;
    }
    if (current) {
      current.text += `\n${trimmed}`;
      continue;
    }
    current = { kind: 'paragraph', text: trimmed };
  }
  close();
  return blocks;
}

function buildSections(blocks: Block[]): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let current: Section = { id: 0, path: [], blocks: [] };

  for (const block of blocks) {
    if (block.kind !== 'heading') {
      current.blocks.push(block);
      continue;
    }
    if (current.blocks.length || current.path.length) sections.push(current);
    const level = block.level ?? 1;
    while (stack.length && stack.at(-1)!.level >= level) stack.pop();
    stack.push({ level, text: block.text });
    current = {
      id: sections.length + 1,
      path: stack.map((h) => `${'#'.repeat(h.level)} ${h.text}`),
      heading: block.text,
      blocks: [],
    };
  }
  if (current.blocks.length || current.path.length) sections.push(current);
  return sections;
}

const sentenceSegmenter = new Intl.Segmenter('uk', { granularity: 'sentence' });

const ABBREVIATIONS = new Set([
  'м', 'вул', 'ім', 'просп', 'пров', 'пл', 'буд', 'кв', 'р', 'рр', 'ст', 'с', 'т', 'д', 'п', 'проф', 'доц',
  'акад', 'канд', 'обл', 'тел', 'напр', 'див', 'зав', 'каф', 'ін', 'англ', 'укр', 'тис', 'млн', 'млрд', 'кн',
  'ред', 'вип', 'стор', 'рис', 'табл', 'т.д', 'т.п', 'т.ч', 'т.зв', 'ф.-м.н', 'н.е', 'mr', 'mrs', 'dr', 'prof',
  'etc', 'e.g', 'i.e', 'vs', 'no', 'vol', 'vols', 'pp', 'p', 'ed', 'eds', 'fig', 'et al',
]);

function endsWithAbbreviation(sentence: string): boolean {
  const match = /(?:^|[\s(«"„])([\p{L}][\p{L}.-]{0,6})\.$/u.exec(sentence);
  if (!match) return false;
  const word = match[1]!;
  // A single capital letter is an initial ("П. М. Шпатар").
  if (/^\p{Lu}$/u.test(word)) return true;
  return ABBREVIATIONS.has(word.toLowerCase());
}

/** Splits text into sentences without breaking on common Ukrainian abbreviations and initials. */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const { segment } of sentenceSegmenter.segment(text)) {
    const sentence = segment.trim();
    if (!sentence) continue;
    const previous = sentences.at(-1);
    if (previous !== undefined && endsWithAbbreviation(previous)) sentences[sentences.length - 1] = `${previous} ${sentence}`;
    else sentences.push(sentence);
  }
  return sentences;
}

function splitByWords(text: string, maxTokens: number, count: TokenCounter): string[] {
  const pieces: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    const candidate = current ? `${current} ${word}` : word;
    if (current && count(candidate) > maxTokens) {
      pieces.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

class ChunkBuilder {
  readonly chunks: { text: string; section?: string }[] = [];
  private units: Unit[] = [];
  private openPath: string[] = [];
  tokens = 0;

  constructor(private readonly count: TokenCounter) {}

  get hasContent(): boolean {
    return this.units.some((u) => u.kind !== 'heading');
  }

  has(text: string): boolean {
    return this.units.some((u) => u.text === text);
  }

  /** Adds heading lines of the section that are not already open in the current chunk. */
  openSection(section: Section): void {
    let common = 0;
    while (common < this.openPath.length && common < section.path.length && this.openPath[common] === section.path[common]) {
      common++;
    }
    for (const line of section.path.slice(common)) {
      this.push({ kind: 'heading', text: line, tokens: this.count(line), sectionId: section.id, continuation: false });
    }
    this.openPath = section.path;
  }

  push(unit: Unit): void {
    this.units.push(unit);
    this.tokens += unit.tokens;
  }

  /** Emits the current chunk and returns its content units (used to build overlap). */
  emit(): Unit[] {
    while (this.units.at(-1)?.kind === 'heading') this.units.pop();
    const emitted = this.units;
    const firstContent = emitted.find((u) => u.kind !== 'heading');
    if (firstContent) this.chunks.push({ text: join(emitted), section: firstContent.section });
    this.units = [];
    this.openPath = [];
    this.tokens = 0;
    return emitted.filter((u) => u.kind !== 'heading');
  }
}

function separator(previous: Unit, unit: Unit): string {
  if (previous.kind === 'heading') return '\n';
  if (unit.continuation) return ' ';
  if (unit.kind === 'heading') return '\n\n';
  if ((previous.kind === 'list' && unit.kind === 'list') || (previous.kind === 'row' && unit.kind === 'row')) return '\n';
  return '\n\n';
}

function join(units: Unit[]): string {
  let text = '';
  units.forEach((unit, i) => {
    text += i === 0 ? unit.text : separator(units[i - 1]!, unit) + unit.text;
  });
  return text;
}

/**
 * Splits a document into chunks, respecting structure: sections (headings) first,
 * then paragraphs / list items, then sentences. Sentences are never cut unless a single
 * sentence is longer than the whole chunk budget.
 */
export function chunkText(content: string, options: ChunkerOptions): Chunk[] {
  const { countTokens } = options;
  const blocks = parseBlocks(content);
  const rows = blocks.filter((b) => b.kind === 'row').length;
  const isTable = blocks.length > 10 && rows / blocks.length > 0.6;
  const chunkSize = isTable ? Math.min(options.chunkSize, options.tableChunkSize ?? options.chunkSize) : options.chunkSize;
  const { overlap } = options;
  if (overlap >= chunkSize) throw new Error('overlap must be smaller than chunkSize');

  const sections = buildSections(blocks);

  const builder = new ChunkBuilder(countTokens);
  // A table header is repeated in every chunk that continues the table; without it a chunk of rows is unreadable.
  let tableHeader = tableHeaderOf(blocks);
  // A header that would take half a chunk is cut back to its first line.
  if (tableHeader && countTokens(tableHeader) > chunkSize / 2) tableHeader = tableHeader.split('\n')[0];
  const headerLines = new Set(tableHeader?.split('\n'));

  const toUnits = (section: Section): Unit[] =>
    section.blocks.map((block) => ({
      kind: block.kind,
      text: block.text,
      tokens: countTokens(block.text),
      sectionId: section.id,
      section: section.heading,
      continuation: false,
    }));

  const splitUnit = (unit: Unit, maxTokens: number): Unit[] => {
    const pieces: string[] = [];
    for (const sentence of splitSentences(unit.text)) {
      if (countTokens(sentence) <= maxTokens) pieces.push(sentence);
      else pieces.push(...splitByWords(sentence, maxTokens, countTokens));
    }
    return pieces.map((text, i) => ({
      ...unit,
      text,
      tokens: countTokens(text),
      continuation: i > 0 || unit.continuation,
    }));
  };

  /** Trailing whole blocks (or trailing sentences of the last block) of the same section. */
  const overlapFrom = (emitted: Unit[], section: Section): Unit[] => {
    const carried: Unit[] = [];
    let tokens = 0;
    for (let i = emitted.length - 1; i >= 0; i--) {
      const unit = emitted[i]!;
      if (unit.sectionId !== section.id) break;
      if (tokens + unit.tokens <= overlap) {
        carried.unshift(unit);
        tokens += unit.tokens;
        continue;
      }
      const sentences = splitSentences(unit.text);
      const tail: string[] = [];
      let tailTokens = 0;
      for (let j = sentences.length - 1; j > 0; j--) {
        const t = countTokens(sentences[j]!);
        if (tokens + tailTokens + t > overlap) break;
        tail.unshift(sentences[j]!);
        tailTokens += t;
      }
      if (tail.length) carried.unshift({ ...unit, kind: 'paragraph', text: tail.join(' '), tokens: tailTokens, continuation: false });
      break;
    }
    return carried;
  };

  let previousOwn = false;
  for (const section of sections) {
    const units = toUnits(section);
    const own = Boolean(section.heading && options.startsOwnChunk?.(section.heading));
    const headingTokens = section.path.reduce((sum, line) => sum + countTokens(line), 0);
    const freshCapacity = Math.max(1, chunkSize - headingTokens);
    const sectionTokens = units.reduce((sum, u) => sum + u.tokens, 0);

    // A section that does not fit into a half-filled chunk starts a new chunk.
    if (builder.hasContent && builder.tokens + headingTokens + sectionTokens > chunkSize && builder.tokens >= chunkSize / 2) {
      builder.emit();
    } else if (builder.hasContent && own !== previousOwn) {
      builder.emit();
    }
    previousOwn = own;
    builder.openSection(section);
    // Rows of a PDF table are interleaved with wrapped text, so "the next block is a row" misses most
    // chunks. Every chunk that holds part of a table section gets the column names instead; the
    // section that contains the header rows themselves is left alone.
    const tabular = Boolean(tableHeader) && section.blocks.some((b) => b.kind === 'row')
      && !section.blocks.some((b) => headerLines.has(b.text));
    const lead = units[0];
    if (tableHeader && tabular && lead && !builder.has(tableHeader)) {
      const headerTokens = countTokens(tableHeader);
      if (builder.tokens + headerTokens + lead.tokens <= chunkSize) {
        builder.push({ ...lead, kind: 'row', text: tableHeader, tokens: headerTokens, continuation: false });
      }
    }

    const queue = [...units];
    while (queue.length) {
      const unit = queue.shift()!;
      if (builder.tokens + unit.tokens <= chunkSize) {
        builder.push(unit);
        continue;
      }
      const sentenceCount = splitSentences(unit.text).length;
      if (unit.tokens > freshCapacity || (builder.hasContent && builder.tokens < chunkSize / 2 && sentenceCount > 1)) {
        const pieces = splitUnit(unit, freshCapacity);
        if (pieces.length > 1) {
          queue.unshift(...pieces);
          continue;
        }
      }
      if (!builder.hasContent) {
        // Nothing else fits into a fresh chunk: accept the oversized piece as is.
        builder.push(unit);
        continue;
      }
      const emitted = builder.emit();
      builder.openSection(section);
      // A chunk that continues a table starts with the header row, otherwise its columns are unreadable.
      if (tableHeader && (tabular || unit.kind === 'row') && !headerLines.has(unit.text)) {
        builder.push({ ...unit, kind: 'row', text: tableHeader, tokens: countTokens(tableHeader), continuation: false });
      }
      const carried = overlapFrom(emitted, section);
      while (carried.length && builder.tokens + carried.reduce((s, u) => s + u.tokens, 0) + unit.tokens > chunkSize) {
        carried.shift();
      }
      carried.forEach((u, i) => builder.push(i === 0 ? { ...u, continuation: false } : u));
      queue.unshift(unit);
    }
  }
  builder.emit();

  return builder.chunks.map((chunk, index) => ({
    index,
    text: chunk.text,
    tokens: countTokens(chunk.text),
    section: chunk.section,
  }));
}
