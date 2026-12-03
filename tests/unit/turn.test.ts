import { describe, expect, it } from 'vitest';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';
import { forStudyLevel, isPersonQuestion, isPriceOverview, isProgrammeOverview, retrieveForTurn } from '../../src/rag/turn.js';

const chunk = (id: string, sourceType: RetrievedChunk['sourceType'] = 'page'): RetrievedChunk => ({
  id, dense: 0.8, text: id, title: id, source: `/${id}/`, sourceType, documentId: id, chunkIndex: 0,
});

/** Records every call; a filtered call returns the staff page, an unfiltered one the statute. */
function fakeRetriever() {
  const calls: { filter?: { sourceTypes?: string[] }; topK?: number }[] = [];
  const retriever = {
    retrieve: async (_queries: unknown, overrides: { filter?: { sourceTypes?: string[] }; topK?: number } = {}) => {
      calls.push(overrides);
      const chunks = overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
        ? [{ ...chunk('administratsiia', 'teacher'), text: 'Директор інституту — Шпатар Петро Михайлович' }]
        : [chunk('polozhennia', 'rules'), chunk('zvit', 'news')];
      return { chunks, embeddingMs: 0, searchMs: 0 };
    },
  } as unknown as Pick<Retriever, 'retrieve'>;
  return { retriever, calls };
}

describe('isPersonQuestion', () => {
  it.each([
    'хто директор інституту',
    'Хто директор інституту?',
    'як звати директора',
    "ім'я директора",
    'Хто очолює вчену раду?',
    'хто голова профбюро студентів',
    'Хто завідує кафедрою комп’ютерних наук?',
    'Яка пошта заступника директора?',
  ])('recognises "%s"', (q) => expect(isPersonQuestion(q)).toBe(true));

  it.each([
    'Скільки коштує навчання на бакалавраті?',
    'Де знаходиться інститут?',
    'що таке профспілка',
    'Головна сторінка сайту',
    'Які кафедри є в інституті?',
  ])('leaves "%s" alone', (q) => expect(isPersonQuestion(q)).toBe(false));

  it('keeps a short follow-up about the same person', () => {
    expect(isPersonQuestion('А його пошта?', 'Хто директор інституту?')).toBe(true);
    expect(isPersonQuestion('А скільки коштує навчання на заочній формі магістратури?', 'Хто директор?')).toBe(false);
  });
});

describe('retrieveForTurn', () => {
  // The whole point: over the full index the statute outranks the page that names the director.
  it('searches the staff pages as well for a question about a person, and puts them first', async () => {
    const { retriever, calls } = fakeRetriever();
    const chunks = await retrieveForTurn(retriever, 'Хто директор інституту?');
    expect(calls).toHaveLength(3); // general + people + manual
    expect(calls[1]).toMatchObject({ filter: { sourceTypes: ['teacher', 'article'] } });
    expect(chunks.map((c) => c.id)).toEqual(['administratsiia', 'polozhennia', 'zvit']);
  });

  it('drops old minutes of a staff page whose member list is already in', async () => {
    const members = { ...chunk('rada#0', 'teacher'), documentId: 'rada', text: 'Секретар ради — Городинська Ніна Василівна' };
    const minutes = { ...chunk('rada#5', 'page'), documentId: 'rada' };
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter ? [members] : [minutes, chunk('polozhennia', 'rules')],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Хто секретар ради?')).map((c) => c.id)).toEqual(['rada#0', 'polozhennia']);
    // without a person question the minutes stay: they answer "коли було засідання"
    expect((await retrieveForTurn(retriever, 'Коли було засідання ради?')).map((c) => c.id)).toEqual(['rada#5', 'polozhennia']);
  });

  // Over 27 person questions the routed search rescued the answer twice and wasted the first two
  // context slots in the rest, so a routed chunk now has to score close to the best general hit.
  it('drops a routed chunk that scores far below the best general hit', async () => {
    const scored = (id: string, score: number, sourceType: RetrievedChunk['sourceType'] = 'teacher') => ({
      ...chunk(id, sourceType),
      text: 'Директор інституту',
      dense: score,
    });
    const build = (routedScore: number) =>
      ({
        retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
          chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter ? [scored('profbiuro', routedScore)] : [scored('storinka', 0.9, 'page')],
          embeddingMs: 0,
          searchMs: 0,
        }),
      }) as unknown as Pick<Retriever, 'retrieve'>;

    expect((await retrieveForTurn(build(0.87), 'Хто директор?')).map((c) => c.id)).toEqual(['profbiuro', 'storinka']);
    expect((await retrieveForTurn(build(0.78), 'Хто директор?')).map((c) => c.id)).toEqual(['storinka']);
  });

  // A chunk only the lexical search found has no cosine similarity, so the gap does not apply to it.
  it('keeps a routed chunk that only the lexical search found', async () => {
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
          ? [{ ...chunk('profbiuro', 'teacher'), text: 'Директор інституту', dense: undefined, lexical: 9.4 }]
          : [{ ...chunk('storinka', 'page'), dense: 0.9 }],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Хто директор?')).map((c) => c.id)).toEqual(['profbiuro', 'storinka']);
  });

  // A 4B model answers around a fact buried among five long chunks: measured over the six eval
  // questions whose answer was already in the context, three chunks took them from 2 of 30 runs
  // to 20 of 30. A list question keeps its own, wider limit.
  it('trims the context to the given number of chunks', async () => {
    const many = Array.from({ length: 8 }, (_, i) => chunk(`c${i}`));
    const retriever = {
      retrieve: async (_q: unknown, o: { filter?: { sourceTypes?: string[] } } = {}) => ({ chunks: o.filter?.sourceTypes?.[0] === 'manual' ? [] : many, embeddingMs: 0, searchMs: 0 }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect(await retrieveForTurn(retriever, 'Скільки коштує навчання?')).toHaveLength(3);
    expect(await retrieveForTurn(retriever, 'Скільки коштує навчання?', undefined, 5)).toHaveLength(5);
    // The list question needs one chunk per department, so the narrow limit does not apply.
    expect((await retrieveForTurn(retriever, 'Які є спеціальності')).length).toBeGreaterThan(3);
  });

  // "Вартість навчання" (64 characters, two links) ranked first for "скільки коштує навчання" and
  // took one of three slots from the price table it links to.
  it('puts navigation pages behind real content before trimming', async () => {
    const hub = { ...chunk('vartist', 'price'), tags: ['hub'] };
    const retriever = {
      retrieve: async (_q: unknown, o: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: o.filter?.sourceTypes?.[0] === 'manual' ? [] : [hub, chunk('mag_2024', 'price'), chunk('bak_2026', 'price'), chunk('bak_sk', 'price')],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Скільки коштує навчання')).map((c) => c.id)).toEqual(['mag_2024', 'bak_2026', 'bak_sk']);
    // With nothing better on offer, the hub still fills the slot.
    expect((await retrieveForTurn(retriever, 'Скільки коштує навчання', undefined, 5)).map((c) => c.id)).toEqual(['mag_2024', 'bak_2026', 'bak_sk', 'vartist']);
  });

  // "Де дізнатися вартість навчання на бакалавраті?" is answered by the navigation page itself.
  it('keeps navigation pages in place when the visitor asks where to find something', async () => {
    const hub = { ...chunk('vartist', 'price'), tags: ['hub'] };
    const retriever = {
      retrieve: async (_q: unknown, o: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: o.filter?.sourceTypes?.[0] === 'manual' ? [] : [
          { ...chunk('mag', 'price'), text: 'Комп’ютерні науки | 44 000 | 37 200' },
          hub,
          { ...chunk('bak', 'price'), text: 'Кібербезпека | 57 000 | 42 000' },
          chunk('zvit', 'news'),
        ],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Де дізнатися вартість навчання на бакалавраті?')).map((c) => c.id)).toEqual(['mag', 'vartist', 'bak']);
    expect((await retrieveForTurn(retriever, 'Яка вартість магістратури?')).map((c) => c.id)).toEqual(['mag', 'bak', 'zvit']);
  });

  // Only cosine similarities are compared: a lexical-only general chunk must not raise the best score.
  it('does not let a lexical-only general chunk raise the best dense score', async () => {
    const build = (routedDense: number) =>
      ({
        retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
          chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
            ? [{ ...chunk('profbiuro', 'teacher'), text: 'Директор інституту', dense: routedDense }]
            : [{ ...chunk('storinka', 'page'), dense: 0.9 }, { ...chunk('bm25-only', 'page'), dense: undefined, lexical: 9.4 }],
          embeddingMs: 0,
          searchMs: 0,
        }),
      }) as unknown as Pick<Retriever, 'retrieve'>;
    // 0.88 is 0.02 below the best cosine (0.9): kept. Had the BM25 9.4 become the best, it would be dropped.
    expect((await retrieveForTurn(build(0.88), 'Хто директор?')).map((c) => c.id)).toContain('profbiuro');
    // 0.84 is 0.06 below the best cosine: more than the gap allows, dropped.
    expect((await retrieveForTurn(build(0.84), 'Хто директор?')).map((c) => c.id)).not.toContain('profbiuro');
  });

  // "Хто такий Рябий?" put the Book of Memory first: a page about people resembles any "who is".
  it('drops a routed chunk that names nothing the question names', async () => {
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
          ? [{ ...chunk('knyha-pamiati', 'article'), text: 'Книга пам’яті: випускники, що загинули', dense: 0.9 }]
          : [{ ...chunk('ai-news', 'news'), text: 'лекція асистента Рябого Павла Анатолійовича', dense: 0.9 }],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Хто такий Рябий?')).map((c) => c.id)).toEqual(['ai-news']);
  });

  // "А який у нього науковий ступінь?" after "Хто директор?": the words that identify the page
  // ("директор") are in the previous question, so the follow-up is checked against both.
  it('keeps the staff page for a follow-up that names nothing itself', async () => {
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
          ? [{ ...chunk('administratsiia', 'teacher'), text: 'Директор інституту — Шпатар Петро Михайлович, кандидат технічних наук' }]
          : [chunk('polozhennia', 'rules')],
        embeddingMs: 0,
        searchMs: 0,
      }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    const ids = (await retrieveForTurn(retriever, 'А який у нього науковий ступінь?', 'Хто директор інституту?')).map((c) => c.id);
    expect(ids[0]).toBe('administratsiia');
  });

  // Admin-curated answers lead the context, but only while valid.
  const manualFake = (manualChunks: RetrievedChunk[]) =>
    ({
      retrieve: async (_q: unknown, o: { filter?: { sourceTypes?: string[] } } = {}) => ({
        chunks: o.filter?.sourceTypes?.[0] === 'manual' ? manualChunks : o.filter ? [] : [chunk('page1', 'page')],
        embeddingMs: 0,
        searchMs: 0,
      }),
    }) as unknown as Pick<Retriever, 'retrieve'>;

  it('puts a valid manual record first', async () => {
    const live = { ...chunk('m1', 'manual'), dense: 0.95, tags: ['manual', 'until:2999-01-01'] };
    expect((await retrieveForTurn(manualFake([live]), 'скільки коштує гуртожиток')).map((c) => c.id)).toEqual(['m1', 'page1']);
  });

  it('drops a manual record whose valid_until has passed', async () => {
    const expired = { ...chunk('m1', 'manual'), dense: 0.95, tags: ['manual', 'until:2020-01-01'] };
    expect((await retrieveForTurn(manualFake([expired]), 'скільки коштує гуртожиток')).map((c) => c.id)).toEqual(['page1']);
  });

  // A fetched external page is untrusted: it is indexed, but must not get the front-of-context
  // authoritative boost that a hand-typed record gets.
  it('does not give a fetched link or an upload the authoritative boost', async () => {
    const link = { ...chunk('m1', 'manual'), dense: 0.95, tags: ['manual', 'link'] };
    const upload = { ...chunk('m2', 'manual'), dense: 0.95, tags: ['manual', 'upload'] };
    expect((await retrieveForTurn(manualFake([link]), 'скільки коштує гуртожиток')).map((c) => c.id)).toEqual(['page1']);
    expect((await retrieveForTurn(manualFake([upload]), 'скільки коштує гуртожиток')).map((c) => c.id)).toEqual(['page1']);
  });

  it('runs no topic-specific search for anything else, only the general and manual ones', async () => {
    const { retriever, calls } = fakeRetriever();
    const chunks = await retrieveForTurn(retriever, 'Де знаходиться інститут?');
    expect(calls).toHaveLength(2); // general + manual
    expect(chunks.map((c) => c.id)).toEqual(['polozhennia', 'zvit']);
  });

  it('does not list a chunk twice when both searches find it', async () => {
    const same = chunk('administratsiia', 'teacher');
    const retriever = {
      retrieve: async (_q: unknown, o: { filter?: { sourceTypes?: string[] } } = {}) => ({ chunks: o.filter?.sourceTypes?.[0] === 'manual' ? [] : [same], embeddingMs: 0, searchMs: 0 }),
    } as unknown as Pick<Retriever, 'retrieve'>;
    expect((await retrieveForTurn(retriever, 'Хто директор?')).map((c) => c.id)).toEqual(['administratsiia']);
  });
});

describe('isProgrammeOverview', () => {
  it.each([
    'Які є спеціальності',
    'Які спеціальності є в інституті?',
    'На які спеціальності можна вступити?',
    'Перелік освітніх програм',
    'Які магістерські програми є в інституті?',
    'Які бакалаврські програми є?',
    'Перелік програм магістратури',
  ])(
    'recognises the general question "%s"',
    (q) => expect(isProgrammeOverview(q)).toBe(true),
  );

  // Eight programme pages in the context would push out the page that answers these.
  it.each([
    'Які спеціальності на кафедрі радіотехніки?',
    'Скільки коштує спеціальність комп’ютерні науки?',
    'Чи є спеціальність інженерія програмного забезпечення?',
    'Які освітні програми з видавництва та поліграфії?',
  ])('leaves the specific question "%s" to general retrieval', (q) => expect(isProgrammeOverview(q)).toBe(false));
});

describe('retrieveForTurn for a general programme question', () => {
  it('adds one chunk per programme page ahead of the general results', async () => {
    const calls: { filter?: { sourceTypes?: string[] }; maxPerDocument?: number }[] = [];
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] }; maxPerDocument?: number } = {}) => {
        calls.push(overrides);
        const chunks = overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter ? [chunk('radiotech', 'course'), chunk('corropt', 'course')] : [chunk('mag_2024', 'price')];
        return { chunks, embeddingMs: 0, searchMs: 0 };
      },
    } as unknown as Pick<Retriever, 'retrieve'>;
    const chunks = await retrieveForTurn(retriever, 'Які є спеціальності');
    expect(calls[1]).toMatchObject({ filter: { sourceTypes: ['course'] }, maxPerDocument: 1 });
    expect(chunks.map((c) => c.id)).toEqual(['radiotech', 'corropt', 'mag_2024']);
  });
});

describe('isPriceOverview', () => {
  it.each(['Скільки коштує навчання', 'Скільки коштує навчання?', 'Яка вартість навчання в інституті?', 'Скільки коштує заочна форма?'])(
    'recognises the general question "%s"',
    (q) => expect(isPriceOverview(q)).toBe(true),
  );

  // Naming a level points at one table, which general retrieval finds on its own.
  it.each([
    'Скільки коштує магістратура?',
    'Вартість навчання на бакалавраті',
    'Скільки коштує скорочена форма після коледжу?',
    'Скільки коштує заочна форма навчання в магістратурі з комп’ютерної інженерії?',
    'Хто директор інституту?',
  ])('leaves "%s" to general retrieval', (q) => expect(isPriceOverview(q)).toBe(false));
});

describe('retrieveForTurn for a general price question', () => {
  const priced = (id: string, documentId: string, text: string, extra: Partial<RetrievedChunk> = {}): RetrievedChunk => ({
    ...chunk(id, 'price'),
    documentId,
    text,
    ...extra,
  });

  // From the phone: two of three slots went to the master's table, and the answer said bachelor
  // prices were missing. Then the per-table pick took each table's title block, which in the
  // bachelor's table has no price. Now: per table, the best chunk that actually lists sums.
  it('takes the first chunk with prices from each table, skipping title blocks and hubs', async () => {
    const calls: { filter?: { sourceTypes?: string[] }; maxPerDocument?: number }[] = [];
    const retriever = {
      retrieve: async (_q: unknown, overrides: { filter?: { sourceTypes?: string[] }; maxPerDocument?: number } = {}) => {
        calls.push(overrides);
        const chunks = overrides.filter?.sourceTypes?.[0] === 'manual' ? [] : overrides.filter
          ? [
              priced('vartist', 'vartist', 'Вартість навчання (бакалаврат) Вартість навчання (магістратура)', { tags: ['hub'] }),
              priced('bak#0', 'bak_povn', 'ПЕРЕЛІК спеціальностей та вартості навчання для вступників 2026 року'),
              priced('mag#2', 'mag_2024', "Комп'ютерні науки | 1р 4м | 44 000 | 37 200"),
              priced('bak#16', 'bak_povn', 'Кібербезпека | 3р 10м | 57 000 | 42 000'),
              priced('mag#1', 'mag_2024', 'Фізика | 1р 4м | 44 000 | 37 200'),
              priced('sk#6', 'bak_sk', 'Комп’ютерна інженерія | 2р 10м | 65000 | 57000'),
            ]
          : [chunk('zvit', 'news')];
        return { chunks, embeddingMs: 0, searchMs: 0 };
      },
    } as unknown as Pick<Retriever, 'retrieve'>;
    const chunks = await retrieveForTurn(retriever, 'Скільки коштує навчання');
    expect(calls[1]).toMatchObject({ filter: { sourceTypes: ['price'] } });
    expect(chunks.map((c) => c.id)).toEqual(['mag#2', 'bak#16', 'sk#6']);
  });
});

describe('forStudyLevel', () => {
  const page = (id: string, title: string, text: string, source = `/${id}/`) =>
    ({ id, dense: 0.8, text, title, source, sourceType: 'course', documentId: id, chunkIndex: 0 }) as const;
  const hub = page('hub', 'Спеціальності та освітні програми (Магістратура)', 'Спеціальності кафедр');
  const bachelor = page('bachelor', 'Перший (бакалаврський)', 'Можливість навчання за програмою другого (магістерського) рівня.');
  const department = page('dept', 'Освітні програми кафедри', 'ОПП Комп’ютерна інженерія, Магістр 1,5 р.');
  const unrelated = page('news', 'Новина', 'Студенти виграли турнір.');

  // A bachelor's page that mentions further study at master's level took the master's page's place.
  it('keeps the asked level: pages titled for it first, then pages that mention it, never one titled for another level', () => {
    expect(forStudyLevel('Які магістерські програми є?', [bachelor, department, hub, unrelated]).map((c) => c.id)).toEqual(['hub', 'dept']);
  });

  it('reads the level from a transliterated URL too', () => {
    const fromUrl = page('url', 'Освітні програми', 'Перелік', 'https://x.chnu.edu.ua/osvitni-prohramy/mahistratura/');
    expect(forStudyLevel('Які магістерські програми?', [department, fromUrl]).map((c) => c.id)).toEqual(['url', 'dept']);
  });

  it('changes nothing when the question names no level, or two', () => {
    const all = [bachelor, department, hub];
    expect(forStudyLevel('Які є спеціальності?', all)).toEqual(all);
    expect(forStudyLevel('Які програми бакалаврату та магістратури?', all)).toEqual(all);
  });

  it('keeps the chunks as they were rather than leave the context empty', () => {
    expect(forStudyLevel('Які програми аспірантури?', [bachelor, unrelated])).toEqual([bachelor, unrelated]);
  });
});
