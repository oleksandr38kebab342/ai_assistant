import { describe, expect, it } from 'vitest';
import { normalizeQuestion } from '../../src/chat/normalize.js';
import { isHubPage } from '../../src/knowledge/pipeline.js';

describe('normalizeQuestion', () => {
  // Asked from a phone: the model answered with prices in 5 of 5 runs, and with the duration in
  // 5 of 5 once the verb was "триває".
  it.each([
    ['А скільки йде навчання на магістратурі', 'А скільки триває навчання на магістратурі'],
    ['Скільки іде навчання в бакалавраті?', 'Скільки триває навчання в бакалавраті?'],
    ['скільки займає навчання', 'скільки триває навчання'],
  ])('rewrites "%s"', (input, expected) => expect(normalizeQuestion(input)).toBe(expected));

  it.each([
    'Скільки коштує навчання',
    'Скільки триває навчання в магістратурі?',
    'Хто йде на конференцію?',
    'Де йде навчання першокурсників?',
  ])('leaves "%s" alone', (q) => expect(normalizeQuestion(q)).toBe(q));
});

describe('isHubPage', () => {
  const link = (text: string) => ({ href: '/x/', text });

  // The page that cost a context slot: 64 characters naming two other pages.
  it('recognises a short page that is nothing but links', () => {
    const content = 'Вартість навчання (бакалаврат)\nВартість навчання (магістратура)';
    expect(isHubPage({ content, links: [link('Вартість навчання (бакалаврат)'), link('Вартість навчання (магістратура)')] })).toBe(true);
  });

  // "Кафедри" is as link-dense, but long: the department names are the answer.
  it('keeps a long link list, whose link text is the content', () => {
    const names = Array.from({ length: 11 }, (_, i) => `Кафедра номер ${i} фізико-технічного напряму`);
    expect(isHubPage({ content: names.join('\n'), links: names.map(link) })).toBe(false);
  });

  // The mobility page lists partner universities as links, with text of its own around them.
  it('keeps a short page with text of its own', () => {
    const content = 'Внутрішня академічна мобільність здобувачами освіти: Запорізький національний університет; Хмельницький національний університет.';
    expect(isHubPage({ content, links: [link('Запорізький національний університет')] })).toBe(false);
  });
});
