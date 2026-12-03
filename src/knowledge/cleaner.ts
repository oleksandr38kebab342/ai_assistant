const INVISIBLE = /[­​-‍⁠﻿]/g;
const HORIZONTAL_SPACE = /[ \t\f\v\r   -   　]+/g;
// Ukrainian texts mix several apostrophe characters; unify them so that
// "комп’ютер", "компʼютер" and "комп'ютер" become the same string.
const APOSTROPHE_BETWEEN_LETTERS = /(?<=\p{L})[’ʼ‘`´](?=\p{L})/gu;

/** The character cleanup both forms share, so a line and a text get the same characters. */
function normalizeChars(text: string): string {
  return text.normalize('NFC').replace(INVISIBLE, '').replace(APOSTROPHE_BETWEEN_LETTERS, "'");
}

/** Normalizes a single line of text: invisible chars, spaces, apostrophes. */
export function normalizeInline(text: string): string {
  return normalizeChars(text)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalizes multi-line text while keeping line and paragraph structure. */
export function normalizeText(text: string): string {
  return normalizeChars(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(HORIZONTAL_SPACE, ' ').trimEnd())
    .map((line) => (line.trim() === '' ? '' : line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The first "# Heading" line of a Markdown text: the line as written and its trimmed text. */
export function markdownHeading(text: string): { line: string; title: string } | undefined {
  const heading = /^#\s+(.+)$/m.exec(text);
  return heading ? { line: heading[0], title: heading[1]!.trim() } : undefined;
}
