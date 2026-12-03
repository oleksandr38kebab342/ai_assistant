import { describe, expect, it } from 'vitest';
import { sparseVector, termId, terms } from '../../src/rag/sparse.js';

describe('lexical terms', () => {
  it('stems Ukrainian word forms to the same token', () => {
    expect(terms('директор')).toEqual(terms('директора'));
    expect(terms('директор')).toEqual(terms('директором'));
    expect(terms("Комп'ютерних наук")).toEqual(['компют', 'наук']);
  });

  it('drops stop words and keeps numbers', () => {
    expect(terms('Що це для вас 2025 року')).toEqual(['2025', 'рок']);
  });

  // "рябий" found a student of that name and missed every page about the lecturer, which says
  // "Рябого Павла" and "Павла Рябого": short words were compared whole, endings and all.
  it('merges the case forms of short words and surnames', () => {
    expect(terms('Рябий')).toEqual(terms('Рябого'));
    expect(terms('Рябому')).toEqual(terms('Рябий'));
    expect(terms('науки')).toEqual(terms('наук'));
  });

  // "за" in "відповідає за профорієнтаційну роботу" matched the trade-union page
  it('drops two-letter prepositions', () => {
    expect(terms('відповідає за роботу на кафедрі до 2025 по суті')).toEqual(['відпов', 'робот', 'кафедр', '2025', 'сут']);
  });

  it('leaves numbers, Latin words and very short stems alone', () => {
    expect(terms('2025 Erasmus')).toEqual(['2025', 'erasmus']);
    // cutting "-а" from "мова" would leave a two-letter stem
    expect(terms('мова')).toEqual(['мов']);
    expect(terms('дні')).toEqual(['дні']);
  });
});

describe('sparseVector', () => {
  it('weights repeated terms with BM25 saturation, queries stay flat', () => {
    const document = sparseVector('плагіат плагіат плагіат перевірка');
    const query = sparseVector('плагіат перевірка', { query: true });
    const weightOf = (v: { indices: number[]; values: number[] }, term: string) => v.values[v.indices.indexOf(termId(term))];

    expect(weightOf(document, 'плагіа')).toBeGreaterThan(weightOf(document, 'переві')!);
    // saturation: three occurrences are worth less than three times one
    expect(weightOf(document, 'плагіа')).toBeLessThan(3 * weightOf(document, 'переві')!);
    expect(query.values).toEqual([1, 1]);
  });

  // Without length normalisation a long chunk wins purely by mentioning more words.
  it('weights a term lower in a longer chunk', () => {
    const weightOf = (v: { indices: number[]; values: number[] }, term: string) => v.values[v.indices.indexOf(termId(term))]!;
    const short = sparseVector('плагіат перевірка робіт');
    const long = sparseVector(`плагіат перевірка робіт ${'додатковий текст сторінки інституту '.repeat(20)}`);

    expect(weightOf(long, 'плагіа')).toBeLessThan(weightOf(short, 'плагіа'));
    expect(sparseVector('плагіат', { query: true }).values).toEqual([1]);
  });

  it('produces an empty vector for text without terms', () => {
    expect(sparseVector('!!! ...')).toEqual({ indices: [], values: [] });
  });
});
