import { describe, expect, it } from 'vitest';
import { chunkText, parseBlocks, splitSentences } from '../../src/knowledge/chunker.js';

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

function paragraph(topic: string, sentences: number): string {
  return Array.from({ length: sentences }, (_, i) => `Речення ${i + 1} про ${topic} містить кілька звичайних слів для перевірки.`).join(' ');
}

describe('splitSentences', () => {
  it('does not split on abbreviations and initials', () => {
    const text = 'Адреса: м. Чернівці, вул. Коцюбинського, 2. Директор — П. М. Шпатар. Заснований у 1940 р. Працює й досі!';
    expect(splitSentences(text)).toEqual([
      'Адреса: м. Чернівці, вул. Коцюбинського, 2.',
      'Директор — П. М. Шпатар.',
      'Заснований у 1940 р. Працює й досі!',
    ]);
  });
});

describe('parseBlocks', () => {
  it('recognizes headings, paragraphs, list items and table rows', () => {
    const blocks = parseBlocks('## Ціни\n\nПерший рядок\nпродовження\n\n- пункт один\n- пункт два\n\nРівень | Ціна\nB2 | 2500');
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'row', 'row']);
    expect(blocks[1]!.text).toBe('Перший рядок\nпродовження');
  });
});

describe('chunkText', () => {
  it('keeps a short document in one chunk', () => {
    const content = '## Контакти\nТелефон: +38 000 000 00 00';
    const chunks = chunkText(content, { chunkSize: 100, overlap: 10, countTokens: words });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ index: 0, text: content, section: 'Контакти' });
  });

  const content = [
    '## Вступ',
    paragraph('вступ', 6),
    '## Навчання',
    paragraph('лекції', 8),
    '',
    paragraph('практику', 8),
    '',
    '- перший пункт списку',
    '- другий пункт списку',
    '## Ціни',
    paragraph('ціни', 12),
  ].join('\n\n');
  const options = { chunkSize: 60, overlap: 15, countTokens: words };
  const chunks = chunkText(content, options);

  it('respects the chunk size', () => {
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) expect(chunk.tokens).toBeLessThanOrEqual(options.chunkSize);
  });

  it('never cuts a sentence in the middle', () => {
    for (const sentence of splitSentences(content.replace(/^#+ .*$/gm, '').replace(/^- /gm, ''))) {
      expect(chunks.some((c) => c.text.includes(sentence))).toBe(true);
    }
  });

  it('repeats the section heading in continuation chunks', () => {
    const prices = chunks.filter((c) => c.section === 'Ціни');
    expect(prices.length).toBeGreaterThan(1);
    for (const chunk of prices) expect(chunk.text.startsWith('## Ціни\n')).toBe(true);
  });

  it('overlaps consecutive chunks of the same section', () => {
    const prices = chunks.filter((c) => c.section === 'Ціни');
    for (let i = 1; i < prices.length; i++) {
      const firstSentence = splitSentences(prices[i]!.text.replace('## Ціни\n', ''))[0]!;
      expect(prices[i - 1]!.text).toContain(firstSentence);
    }
  });

  it('splits a sentence longer than the chunk by words', () => {
    const longSentence = Array.from({ length: 100 }, (_, i) => `слово${i}`).join(' ');
    const result = chunkText(longSentence, { chunkSize: 30, overlap: 5, countTokens: words });
    expect(result.length).toBeGreaterThanOrEqual(4);
    for (const chunk of result) expect(chunk.tokens).toBeLessThanOrEqual(30);
  });

  it('returns no chunks for empty content', () => {
    expect(chunkText('   \n\n  ', options)).toEqual([]);
  });

  it('repeats the table header in every chunk of a long table', () => {
    const header = 'Спеціальність | Денна форма | Заочна форма';
    const rows = Array.from({ length: 40 }, (_, i) => `Спеціальність номер ${i} | ${40 + i} 000 | ${30 + i} 000`);
    const table = chunkText([header, ...rows].join('\n'), { chunkSize: 80, overlap: 10, countTokens: words });
    expect(table.length).toBeGreaterThan(2);
    for (const chunk of table) {
      expect(chunk.text.startsWith(header)).toBe(true);
      expect(chunk.tokens).toBeLessThanOrEqual(80);
    }
  });

  // A university-wide price PDF: a header spread over several lines, then one section per faculty.
  // Chunks used to carry neither the column names nor the faculty, so the model listed other
  // faculties' prices and labelled the two columns "мінімум/максимум".
  it('gives every chunk of a sectioned table its faculty and all header lines', () => {
    const faculty = (name: string, code: string) => [
      `## ${name}`,
      ...Array.from({ length: 25 }, (_, i) => `Програма ${code} ${i} | 1р 4м | 38 ${100 + i} | 29 ${500 + i}`),
    ];
    const content = [
      'Перелік спеціальностей і вартості навчання для вступників',
      'Спеціальність | Код | Термін | навчання',
      'року навчання, грн.',
      'Денна | Заочна',
      ...faculty('ГЕОГРАФІЧНИЙ ФАКУЛЬТЕТ', 'ГЕО'),
      ...faculty('ЮРИДИЧНИЙ ФАКУЛЬТЕТ', 'ЮР'),
    ].join('\n');
    const chunks = chunkText(content, { chunkSize: 90, overlap: 10, countTokens: words });
    const data = chunks.filter((c) => /Програма/.test(c.text));
    expect(data.length).toBeGreaterThan(3);
    for (const chunk of data) {
      expect(chunk.text).toContain('Денна | Заочна');
      expect(chunk.text).toContain('року навчання, грн.');
      expect(chunk.text).toMatch(/^## (ГЕОГРАФІЧНИЙ|ЮРИДИЧНИЙ) ФАКУЛЬТЕТ/m);
    }
    // A law chunk that does not also open with geography holds no geography rows.
    for (const chunk of data.filter((c) => !c.text.includes('ГЕОГРАФІЧНИЙ'))) {
      expect(chunk.text).not.toMatch(/Програма ГЕО/);
    }
  });

  it('keeps a one-line header for a plain table without sections', () => {
    const header = 'Прізвище | Посада | Пошта';
    const rows = Array.from({ length: 40 }, (_, i) => `Людина ${i} | Посада ${i} | p${i}@chnu.edu.ua`);
    const table = chunkText([header, ...rows].join('\n'), { chunkSize: 60, overlap: 5, countTokens: words });
    expect(table.length).toBeGreaterThan(2);
    for (const chunk of table.slice(1)) {
      expect(chunk.text.startsWith(`${header}\n`)).toBe(true);
      // The first data row is never mistaken for a second header line.
      expect(chunk.text.split('\n')[1]).not.toBe('Людина 0 | Посада 0 | p0@chnu.edu.ua');
    }
  });
});

describe('chunkText startsOwnChunk', () => {
  // Short sections are normally packed together; a member list must not share a chunk with the
  // minutes below it, or the 2023 secretary rides along with the current one.
  const content = [
    '## Склад ради',
    'Городинська Ніна Василівна — Секретар ради.',
    '## Порядки денні засідань',
    'Протокол № 1. Секретар: Тетяна ФАЛІНСЬКА.',
    '## Контакти',
    'Пошта ради.',
  ].join('\n');
  const minutes = (heading: string) => heading.startsWith('Порядки');

  it('packs short sections together by default', () => {
    expect(chunkText(content, { chunkSize: 100, overlap: 10, countTokens: words })).toHaveLength(1);
  });

  it('starts a chunk at the section and another one after it', () => {
    const chunks = chunkText(content, { chunkSize: 100, overlap: 10, countTokens: words, startsOwnChunk: minutes });
    expect(chunks.map((c) => c.section)).toEqual(['Склад ради', 'Порядки денні засідань', 'Контакти']);
    expect(chunks[0]!.text).not.toContain('ФАЛІНСЬКА');
  });
});
