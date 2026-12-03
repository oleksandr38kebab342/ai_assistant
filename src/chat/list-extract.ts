import type { LlmClient } from '../llm/types.js';
import type { RetrievedChunk } from '../rag/retrieval.js';

/** One fragment's items are a handful of short lines. */
const EXTRACT_TOKENS = 300;
const NONE = 'NONE';
const ATTRIBUTE_LINE = /^[\p{L}\s]{1,30}:\s*\S/u;

const EXTRACT_PROMPT = [
  'You read one fragment of a website page and copy out the items that answer the question.',
  '- One line per item: its own name (for a programme, the programme title), followed on the same line by its code, level and year if the fragment gives them.',
  '- A heading that gives only a level or a year is not a name: take the name from the line under it and add that heading to it. Never add a level or a year the fragment does not give for that item.',
  '- A heading that only names a department, a section or a group of items is not an item.',
  '- Every matching item in the fragment, none skipped, none merged, none invented.',
  '- An item named only in a heading counts too, even when the text under it lists forms, minutes or files about it.',
  `- If the fragment has no matching item, output exactly ${NONE}.`,
  '- Output the items only: no introduction, no explanation.',
].join('\n');

export interface ListItem {
  text: string;
  /** The chunk the item was copied from: its page is the item's source. */
  chunk: RetrievedChunk;
}

function itemOf(line: string): string | undefined {
  const text = line
    .replace(/^\s*(?:[-*•–]|\d+[.)])\s*/u, '')
    .replace(/\*\*/g, '')
    .trim();
  if (!text || text.toUpperCase().startsWith(NONE) || text.endsWith(':')) return undefined;
  // "рік: 2023-2024", "level: master": an attribute the model put on a line of its own, not an item.
  if (ATTRIBUTE_LINE.test(text)) return undefined;
  return text;
}

/** "Магістр (2025)": a level or a label with a year in brackets and no name of its own. */
const HEADING_ONLY = /^[\p{L}\s.]{1,30}\(\s*\d{4}[^)]*\)$/u;

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
}

/**
 * A heading the model copied without the name under it ("Магістр (2025)" above `ОПП "Алгоритмічне…"`)
 * gets that name back from the fragment: the first unused heading line holding all of its words, then
 * the next line of text. Left as it was when the fragment has no such heading.
 */
function withName(item: string, fragment: string, used: Set<number>): string {
  if (!HEADING_ONLY.test(item)) return item;
  const words = wordsOf(item);
  const lines = fragment.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const own = new Set(wordsOf(lines[i]!));
    if (!words.every((w) => own.has(w))) continue;
    const next = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (!next) return item;
    used.add(i);
    // The line under the heading often runs on into the page's links ("… Освітня програма Форма для
    // відгуків"); a quoted title is where the name ends.
    const name = /^.*?["«“][^"»”]+["»”]/u.exec(next)?.[0] ?? next;
    return `${name} — ${lines[i]!.replace(/^#+\s*/, '')}`;
  }
  return item;
}

/** This many lines of one page with the same opening words and no codes or years are its menu. */
const NAVIGATION_RUN = 3;

/**
 * A hub page lists sections ("Спеціальності кафедри радіотехніки…", "Спеціальності кафедри оптики…"),
 * and the model copies them out as if they were the items. Such a run shares its first two words and
 * carries no code or year; real items (a programme with its code, a price with its year) do.
 */
function withoutNavigation(items: string[]): string[] {
  const opening = (text: string) => wordsOf(text).slice(0, 2).join(' ');
  const runs = new Map<string, number>();
  for (const text of items) if (!/\d/.test(text)) runs.set(opening(text), (runs.get(opening(text)) ?? 0) + 1);
  return items.filter((text) => /\d/.test(text) || (runs.get(opening(text)) ?? 0) < NAVIGATION_RUN);
}

/** Same item from two pages, or twice on one: compared without case, quotes and spacing. */
function keyOf(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/["'«»“”„]/g, '')
      // The same programme's editions ("… 2026", "… 2025", "… (2023)") are one item: the first stays,
      // and pages list the newest edition first. Asked to merge them itself, the model dropped items.
      .replace(/\b(?:19|20)\d{2}(?:\s*[–-]\s*(?:19|20)?\d{2,4})?\b/g, '')
      .replace(/[()\s,.;:–-]+/g, ' ')
      .trim()
  );
}

/**
 * The items each chunk names, chunk by chunk. A small model asked to list programmes from seven
 * differently formatted pages at once names the ones in the most common format and drops the rest
 * (measured: 6 of 9); asked about one fragment at a time it copies them out. Fragments are read in
 * order and duplicates dropped. A failed call skips its fragment; the caller falls back to the plain
 * context when nothing at all was found.
 */
export async function extractListItems(
  llm: Pick<LlmClient, 'events'>,
  question: string,
  chunks: RetrievedChunk[],
  signal?: AbortSignal,
): Promise<ListItem[]> {
  const items: ListItem[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    signal?.throwIfAborted();
    const messages = [
      { role: 'system' as const, content: EXTRACT_PROMPT },
      { role: 'user' as const, content: `Question: ${question}\n\nFragment of the page "${chunk.title}":\n${chunk.text}` },
    ];
    let output = '';
    try {
      for await (const event of llm.events(messages, { signal, temperature: 0, numPredict: EXTRACT_TOKENS })) output += event.text;
    } catch {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      continue;
    }
    const headings = new Set<number>();
    const found: string[] = [];
    for (const line of output.split(/\r?\n/)) {
      const raw = itemOf(line);
      const text = raw === undefined ? undefined : withName(raw, chunk.text, headings);
      // "ОНП «П": a line the model cut off. A name has at least two real words (checked after a bare
      // "Магістр (2025)" heading got its name back).
      if (text && (text.match(/\p{L}{3,}/gu) ?? []).length >= 2) found.push(text);
    }
    const kept = withoutNavigation(found);
    for (const text of kept.length ? kept : quotedHeadings(chunk.text)) {
      if (seen.has(keyOf(text))) continue;
      seen.add(keyOf(text));
      items.push({ text, chunk });
    }
  }
  return items;
}

/**
 * Named items in the fragment's headings ("### ОНП «Фотоніка: комп'ютерні оптичні системи»"), for a
 * fragment the model found nothing in: under such a heading the page lists questionnaires and minutes,
 * and the model then judged that no programme was there. Only a name in quotes counts, so a hub's
 * "Спеціальності кафедри …" headings never come back this way.
 */
function quotedHeadings(fragment: string): string[] {
  return fragment
    .split(/\r?\n/)
    .filter((line) => /^#{1,6}\s/.test(line) && /[«"“][^»"”]{3,}[»"”]/u.test(line))
    .map((line) => line.replace(/^#+\s*/, '').trim());
}

/** A copied line can drag the rest of the page line along ("… Освітня програма Форма для відгуків"). */
const MAX_ITEM_CHARS = 160;

function shortened(text: string): string {
  if (text.length <= MAX_ITEM_CHARS) return text;
  const cut = text.lastIndexOf(' ', MAX_ITEM_CHARS);
  return `${text.slice(0, cut > 40 ? cut : MAX_ITEM_CHARS)}…`;
}

/**
 * The answer to a list question, put together here rather than by the model: asked to write it from
 * a clean list of eleven, the model kept six. Items are grouped under the page they came from, in
 * the order the pages were found. `lines` is the same text split into lines, for translation.
 */
export function renderList(items: ListItem[], intro: string): string {
  const byPage = new Map<string, string[]>();
  for (const item of items) {
    const page = item.chunk.title;
    byPage.set(page, [...(byPage.get(page) ?? []), shortened(item.text)]);
  }
  const lines = [intro];
  for (const [page, texts] of byPage) {
    lines.push('', `**${page}**`, ...texts.map((t) => `- ${t}`));
  }
  return lines.join('\n');
}

const TRANSLATE_TOKENS_PER_LINE = 60;
const TRANSLATE_BATCH = 8;

/** The digits of a line in order: codes, years and terms survive any translation unchanged. */
function digitsOf(text: string): string {
  return (text.match(/\d+/g) ?? []).join(' ');
}

/**
 * The rendered list in another language, line by line. The lines go out numbered and come back
 * numbered; a line the model leaves out or garbles keeps its original text, so translating can
 * never shorten the list.
 */
export async function translateList(
  llm: Pick<LlmClient, 'events'>,
  rendered: string,
  language: string,
  signal?: AbortSignal,
): Promise<string> {
  const lines = rendered.split('\n');
  const numbered = lines.map((line, i) => ({ i, line })).filter(({ line }) => line.trim());
  const translated = new Map<number, string>();
  // A few lines at a time: with a long list the small model drops or shifts lines.
  for (let start = 0; start < numbered.length; start += TRANSLATE_BATCH) {
    const batch = numbered.slice(start, start + TRANSLATE_BATCH);
    const messages = [
      {
        role: 'system' as const,
        content: [
          `Translate each numbered line into ${language}.`,
          '- Keep every number at the start of a line, and keep the lines in the same order.',
          '- Keep codes, years, abbreviations and the markers "-" and "**" as they are.',
          '- Output the numbered lines only.',
        ].join('\n'),
      },
      { role: 'user' as const, content: batch.map(({ i, line }) => `${i + 1}. ${line}`).join('\n') },
    ];
    let output = '';
    try {
      for await (const event of llm.events(messages, { signal, temperature: 0, numPredict: TRANSLATE_TOKENS_PER_LINE * batch.length })) {
        output += event.text;
      }
    } catch {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      continue;
    }
    for (const line of output.split(/\r?\n/)) {
      const m = /^\s*(\d+)[.)]\s*(.+)$/.exec(line);
      if (m) translated.set(Number(m[1]) - 1, m[2]!.trim());
    }
  }
  return lines
    .map((line, i) => {
      const t = translated.get(i);
      if (!line.trim() || !t) return line;
      // A line whose codes and years changed is another line's translation (the model shifted the
      // numbering): the original stays rather than a wrong item.
      if (digitsOf(t) !== digitsOf(line)) return line;
      // The list markers are structure: keep them whatever the model did to them.
      if (line.startsWith('- ')) return `- ${t.replace(/^-\s*/, '')}`;
      if (line.startsWith('**')) return `**${t.replace(/\*\*/g, '')}**`;
      return t;
    })
    .join('\n');
}

/** The context the answer is written from: the complete list, each item with the page it came from. */
export function listContext(items: ListItem[]): string {
  return [
    'Complete list of the matching items found on the site pages (name every one of them in the answer):',
    ...items.map((item) => `- ${item.text} (page: ${item.chunk.title})`),
  ].join('\n');
}
