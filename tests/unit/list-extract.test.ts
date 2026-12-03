import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../../src/chat/history.js';
import { extractListItems, renderList, translateList } from '../../src/chat/list-extract.js';
import { ChatService } from '../../src/chat/service.js';
import type { ChatMessage, LlmClient } from '../../src/llm/types.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';
import { overviewQuestion } from '../../src/rag/turn.js';

const chunk = (id: string, title: string, text: string): RetrievedChunk => ({
  id,
  dense: 0.8,
  text,
  title,
  source: `/${id}/`,
  sourceType: 'course',
  documentId: id,
  chunkIndex: 0,
});

/** A model that answers each call with the next scripted output. */
function scripted(outputs: string[]) {
  const calls: ChatMessage[][] = [];
  return {
    calls,
    async *events(messages: ChatMessage[]) {
      calls.push(messages);
      yield { text: outputs.shift() ?? '', done: true as const, promptTokens: 1, completionTokens: 1 };
    },
  };
}

describe('extractListItems', () => {
  it('reads each chunk on its own and keeps the items in page order, without duplicates', async () => {
    const llm = scripted(['- Магістр G5 Радіотехніка (2026)\n- Магістр F5 Кібербезпека (2026)', 'NONE', '- Магістр F5 Кібербезпека (2026)']);
    const items = await extractListItems(llm, 'Які магістерські програми?', [chunk('a', 'A', 'x'), chunk('b', 'B', 'y'), chunk('c', 'C', 'z')]);
    expect(llm.calls).toHaveLength(3);
    expect(items.map((i) => [i.text, i.chunk.id])).toEqual([
      ['Магістр G5 Радіотехніка (2026)', 'a'],
      ['Магістр F5 Кібербезпека (2026)', 'a'],
    ]);
  });

  // The model copied "Магістр (2025)" without the programme title under it.
  it('gives a bare level-and-year heading back its name from the line under it', async () => {
    const page = '## Магістр (2025, діюча з 01.09.2025)\nОПП "Алгоритмічне та програмне забезпечення" ОР Магістр Освітня програма Форма для відгуків';
    const items = await extractListItems(scripted(['Магістр (2025)']), 'q', [chunk('a', 'A', page)]);
    expect(items.map((i) => i.text)).toEqual(['ОПП "Алгоритмічне та програмне забезпечення" — Магістр (2025, діюча з 01.09.2025)']);
  });

  it('drops a hub page’s section headings and attribute lines, keeps the items with codes', async () => {
    const output = [
      'Спеціальності кафедри радіотехніки',
      'Спеціальності кафедри оптики',
      'Спеціальності кафедри фізики',
      'рік: 2023-2024',
      'Магістр G5 Радіотехніка (2026)',
    ].join('\n');
    const items = await extractListItems(scripted([output]), 'q', [chunk('a', 'A', 'x')]);
    expect(items.map((i) => i.text)).toEqual(['Магістр G5 Радіотехніка (2026)']);
  });

  it('skips a chunk whose call fails and keeps the rest', async () => {
    let call = 0;
    const llm = {
      async *events() {
        if (call++ === 0) throw new Error('model unavailable');
        yield { text: '- Магістр F5 Кібербезпека (2026)', done: true as const, promptTokens: 1, completionTokens: 1 };
      },
    };
    const items = await extractListItems(llm, 'q', [chunk('a', 'A', 'x'), chunk('b', 'B', 'y')]);
    expect(items.map((i) => i.chunk.id)).toEqual(['b']);
  });
});

describe('renderList and translateList', () => {
  const items = [
    { text: 'Магістр G5 Радіотехніка (2026)', chunk: chunk('a', 'Кафедра радіотехніки', '') },
    { text: 'Магістр F5 Кібербезпека (2026)', chunk: chunk('a', 'Кафедра радіотехніки', '') },
    { text: 'E5 Фізика та астрономія (магістратура)', chunk: chunk('b', 'Кафедра фізики', '') },
  ];

  it('groups the items under the page they came from', () => {
    expect(renderList(items, 'Ось що зазначено:')).toBe(
      ['Ось що зазначено:', '', '**Кафедра радіотехніки**', '- Магістр G5 Радіотехніка (2026)', '- Магістр F5 Кібербезпека (2026)', '', '**Кафедра фізики**', '- E5 Фізика та астрономія (магістратура)'].join('\n'),
    );
  });

  it('translates line by line and never loses a line: a shifted or missing line keeps its original', async () => {
    const rendered = renderList(items, 'Ось що зазначено:');
    // Line 4 is missing, line 5 carries line 8's text (other codes), the rest is fine.
    const llm = scripted([
      [
        '1. Here is what is listed:',
        '3. **Radio engineering department**',
        '5. - E5 Physics and astronomy (master)',
        '7. **Physics department**',
        '8. - E5 Physics and astronomy (master)',
      ].join('\n'),
    ]);
    const translated = (await translateList(llm, rendered, 'English')).split('\n');
    expect(translated).toEqual([
      'Here is what is listed:',
      '',
      '**Radio engineering department**',
      '- Магістр G5 Радіотехніка (2026)',
      '- Магістр F5 Кібербезпека (2026)',
      '',
      '**Physics department**',
      '- E5 Physics and astronomy (master)',
    ]);
  });
});

describe('overviewQuestion', () => {
  it('words every overview of one level the same way, in any language', () => {
    expect(overviewQuestion('Які магістерські програми є в інституті?')).toBe('Які магістерські освітні програми є?');
    // The rewrite garbled the level word; the visitor's own "master's" still names it.
    expect(overviewQuestion('Які магіstersкі програми пропонує інститут?', "What master's programmes does the institute offer?")).toBe(
      'Які магістерські освітні програми є?',
    );
    expect(overviewQuestion('Які спеціальності є в інституті?')).toBe('Які спеціальності та освітні програми є?');
    expect(overviewQuestion('Які бакалаврські програми є?')).toBe('Які бакалаврські освітні програми є?');
    expect(overviewQuestion('Які програми аспірантури є?')).toBe('Які освітні програми аспірантури є?');
  });

  it('is undefined for a question that is not an overview', () => {
    expect(overviewQuestion('Хто директор інституту?')).toBeUndefined();
  });
});

describe('a list question in the chat service', () => {
  it('answers with the complete extracted list, without asking the model to write it', async () => {
    const pages = [
      chunk('cs', 'Кафедра комп’ютерних систем', 'ОПП F7 Комп’ютерна інженерія Магістр 1.5р.н.'),
      chunk('rt', 'Кафедра радіотехніки', 'Магістр G5 Радіотехніка (2026)\nМагістр F5 Кібербезпека (2026)'),
    ];
    const llm = scripted(['- ОПП F7 Комп’ютерна інженерія Магістр 1.5р.н.', '- Магістр G5 Радіотехніка (2026)\n- Магістр F5 Кібербезпека (2026)']);
    const retriever = { retrieve: async () => ({ chunks: pages, embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
    const chat = new ChatService(retriever, { ...llm, model: 'fake', load: { active: 0, waiting: 0 } } as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
      siteName: 'Інститут',
      locale: 'uk',
      maxContextTokens: 4000,
      numCtx: 8192,
      maxAnswerTokens: 500,
      extractLists: true,
    });
    const { response } = await chat.answer('Які магістерські програми є в інституті?');
    expect(llm.calls).toHaveLength(2);
    expect(response.answer).toContain('ОПП F7 Комп’ютерна інженерія');
    expect(response.answer).toContain('Магістр G5 Радіотехніка (2026)');
    expect(response.answer).toContain('Магістр F5 Кібербезпека (2026)');
    expect(response.sources.map((s) => s.url).sort()).toEqual(['/cs/', '/rt/']);
  });
});

describe('a half-translated rewrite', () => {
  it('is tried once more, and the clean second rewrite wins', async () => {
    const { rewriteForSearch } = await import('../../src/chat/rewrite.js');
    const llm = scripted(['Які магіstersкі програми пропонує інститут?', 'Які магістерські програми пропонує інститут?']);
    expect(await rewriteForSearch(llm, "What master's programmes does the institute offer?", 'Ukrainian')).toBe('Які магістерські програми пропонує інститут?');
    expect(llm.calls).toHaveLength(2);
  });

  it('keeps the first rewrite when the second is no better', async () => {
    const { rewriteForSearch } = await import('../../src/chat/rewrite.js');
    const llm = scripted(['Які магіstersкі програми?', 'Які магіstersкі програми є?']);
    expect(await rewriteForSearch(llm, "What master's programmes?", 'Ukrainian')).toBe('Які магіstersкі програми?');
  });
});

describe('list items: editions, cut lines, headings', () => {
  it('keeps one edition of a programme listed for several years, and drops a cut-off line', async () => {
    const output = ['ОПП Програмне забезпечення систем, 2025', 'ОПП Програмне забезпечення систем, 2024', 'ОПП Програмне забезпечення систем (2023)', 'ОНП «П'].join('\n');
    const items = await extractListItems(scripted([output]), 'q', [chunk('a', 'A', 'x')]);
    expect(items.map((i) => i.text)).toEqual(['ОПП Програмне забезпечення систем, 2025']);
  });

  // Under the heading the page lists questionnaires and minutes, and the model found "nothing".
  it('takes a quoted name from the fragment’s headings when the model finds nothing', async () => {
    const page = '## РІВЕНЬ ВИЩОЇ ОСВІТИ другий МАГІСТЕРСЬКИЙ\n### ОНП «Фотоніка: комп’ютерні оптичні системи»\n- Анкета для випускників';
    const items = await extractListItems(scripted(['NONE']), 'q', [chunk('a', 'A', page)]);
    expect(items.map((i) => i.text)).toEqual(['ОНП «Фотоніка: комп’ютерні оптичні системи»']);
  });
});
