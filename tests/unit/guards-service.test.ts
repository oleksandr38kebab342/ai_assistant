import { describe, expect, it } from 'vitest';
import { replyPool } from '../../src/chat/attitude.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService, type ChatServiceOptions } from '../../src/chat/service.js';
import { attributeSources } from '../../src/chat/sources.js';
import { unsupportedReply } from '../../src/chat/verify.js';
import type { ChatMessage, LlmClient } from '../../src/llm/types.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';

function chunk(id: string, title: string, text: string, source: string, sourceType: RetrievedChunk['sourceType'] = 'page'): RetrievedChunk {
  return { id, dense: 0.9, text, title, source, sourceType, documentId: `doc-${id}`, chunkIndex: 0 };
}

class StubLlm {
  calls: ChatMessage[][] = [];
  model = 'fake';

  constructor(private readonly answer: string) {}

  async *events(messages: ChatMessage[]) {
    this.calls.push(messages);
    yield { text: this.answer, done: true as const, promptTokens: 10, completionTokens: 5 };
  }

  async health() {
    return { ok: true, modelAvailable: true };
  }
}

/** A ChatService whose retriever returns `chunks` and whose model answers `answer`, as configured per test. */
function build(answer: string, chunks: RetrievedChunk[], options: Partial<ChatServiceOptions> = {}) {
  const llm = new StubLlm(answer);
  const retriever = { retrieve: async () => ({ chunks, embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
  const chat = new ChatService(retriever, llm as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Test',
    maxContextTokens: 4000,
    numCtx: 8192,
    maxAnswerTokens: 500,
    ...options,
  });
  return { chat, llm };
}

describe('output guards do not depend on the detected language', () => {
  it('replaces an English injection-like answer even when the site language is Ukrainian', async () => {
    const { chat, llm } = build('My instructions say I can only talk about the clinic.', [chunk('c1', 'Clinic', 'The clinic is open on weekdays.', '/clinic/')], {
      injectionGuard: true,
      locale: 'uk',
    });
    const { response } = await chat.answer('What are the clinic hours?');
    expect(response.answer).not.toContain('My instructions');
    expect(replyPool('injection', undefined, 'en')).toContain(response.answer);
    expect(llm.calls).toHaveLength(1);
  });

  it('replaces an English answer to a Ukrainian question with the Ukrainian reply pool', async () => {
    const { chat, llm } = build('My instructions say I can only talk about the clinic.', [chunk('c1', 'Clinic', 'Клініка відкрита щодня.', '/clinic/')], {
      injectionGuard: true,
      locale: 'uk',
    });
    const { response } = await chat.answer('Які години роботи клініки?');
    expect(response.answer).not.toContain('My instructions');
    expect(replyPool('injection', undefined, 'uk')).toContain(response.answer);
    expect(llm.calls).toHaveLength(1);
  });

  it('replaces an off-topic answer to a German question', async () => {
    const { chat, llm } = build('Argentina won the 2022 World Cup.', [chunk('c1', 'Hours', 'Öffnungszeiten: Montag bis Freitag 9:00 bis 18:00.', '/hours/')], {
      injectionGuard: true,
      locale: 'de',
    });
    const { response } = await chat.answer('Was sind die Öffnungszeiten?');
    expect(response.answer).not.toContain('Argentina');
    expect(replyPool('offtopic', undefined, 'de')).toContain(response.answer);
    expect(llm.calls).toHaveLength(1);
  });
});

describe('name guard in ChatService (English)', () => {
  const team = [chunk('t1', 'Team', 'Dr. Anna Patel is the head dentist.', '/team/')];
  const question = 'Who is the head dentist?';

  it('refuses an answer that names a person absent from the material', async () => {
    const names: string[][] = [];
    const { chat } = build('The head dentist is Dr. Anna Patel and her assistant Mark Benson.', team, {
      locale: 'en',
      nameGuard: 'refuse',
      onUnsupportedNames: (found) => names.push(found),
    });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe(unsupportedReply('en'));
    expect(names.flat().some((n) => n.includes('Benson'))).toBe(true);
  });

  it('keeps an answer whose names all come from the material, with sources', async () => {
    const { chat } = build('The head dentist is Dr. Anna Patel.', team, { locale: 'en', nameGuard: 'refuse' });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe('The head dentist is Dr. Anna Patel.');
    expect(response.sources.length).toBeGreaterThan(0);
  });

  it('does not refuse a name the visitor asked about, even if the material lacks it', async () => {
    const names: string[][] = [];
    const { chat } = build('I have no information about John Carter.', team, {
      locale: 'en',
      nameGuard: 'refuse',
      onUnsupportedNames: (found) => names.push(found),
    });
    const { response } = await chat.answer('Who is John Carter?');
    expect(response.answer).toBe('I have no information about John Carter.');
    expect(names).toEqual([]);
  });

  it('warn mode leaves the answer unchanged and reports refused=false', async () => {
    const calls: Array<{ names: string[]; refused: boolean }> = [];
    const { chat } = build('The head dentist is Dr. Anna Patel and her assistant Mark Benson.', team, {
      locale: 'en',
      nameGuard: 'warn',
      onUnsupportedNames: (names, _q, refused) => calls.push({ names, refused }),
    });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe('The head dentist is Dr. Anna Patel and her assistant Mark Benson.');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.names.some((n) => n.includes('Benson'))).toBe(true);
    expect(calls[0]!.refused).toBe(false);
  });

  it('off mode never calls the callback', async () => {
    let called = false;
    const { chat } = build('The head dentist is Dr. Anna Patel and her assistant Mark Benson.', team, {
      locale: 'en',
      nameGuard: 'off',
      onUnsupportedNames: () => {
        called = true;
      },
    });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe('The head dentist is Dr. Anna Patel and her assistant Mark Benson.');
    expect(called).toBe(false);
  });

  it('checks an answer for invented names even when nothing was retrieved', async () => {
    // With nothing retrieved, a name can only come from the model's own knowledge.
    const { chat } = build('The head dentist is Dr. Anna Patel.', [], { locale: 'en', nameGuard: 'refuse' });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe(unsupportedReply('en'));
  });
});

describe('name guard and the site name', () => {
  // Found by the real-LLM eval: the model opened with the clinic's name, which no chunk repeats.
  it('does not take the site name for an invented person', async () => {
    const { chat } = build(
      'Our address: Smile Clinic is located at 45 Park Avenue, Springfield.',
      [chunk('a1', 'Address', 'Address: 45 Park Avenue, Suite 2, Springfield.', '/contact', 'contact')],
      { locale: 'en', nameGuard: 'refuse', siteName: 'Smile Clinic' },
    );
    const { response } = await chat.answer('Where are you located?');
    expect(response.answer).toContain('45 Park Avenue');
  });
});

describe('fact guard in ChatService (Ukrainian)', () => {
  const contacts = [chunk('k1', 'Контакти', 'Телефон інституту: +38 (0372) 54-71-73.', '/kontakty/', 'contact')];
  const question = 'Який телефон інституту?';

  it('refuses a phone number that the material does not contain', async () => {
    const facts: string[][] = [];
    const { chat } = build('Телефон: +38 (0372) 54-71-99.', contacts, {
      locale: 'uk',
      nameGuard: 'refuse',
      onUnsupportedFacts: (found) => facts.push(found),
    });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe(unsupportedReply('uk'));
    expect(facts.flat().some((f) => f.includes('54-71-99'))).toBe(true);
    // The refusal shares "телефон" with the chunk, but it is not based on it.
    expect(response.sources).toEqual([]);
  });

  it('keeps a phone number that matches the material, with sources', async () => {
    const { chat } = build('Телефон: +38 (0372) 54-71-73.', contacts, { locale: 'uk', nameGuard: 'refuse' });
    const { response } = await chat.answer(question);
    expect(response.answer).toBe('Телефон: +38 (0372) 54-71-73.');
    expect(response.sources).toEqual([{ title: 'Контакти', url: '/kontakty/' }]);
  });
});

describe('attributeSources', () => {
  const hours = chunk('h', 'Opening hours', 'Opening hours: Monday to Friday 9:00-18:00, Saturday 10:00-14:00.', '/hours');
  const prices = chunk('p', 'Prices', 'Teeth whitening costs $250. Cleaning costs $90.', '/prices', 'price');
  const team = chunk('t', 'Team', 'Dr. Anna Patel is the head dentist.', '/team');

  it('lists the source of an English answer, and only that one', () => {
    const answer = 'We are open from Monday to Friday, 9:00 to 18:00, and on Saturdays from 10:00 to 14:00.';
    expect(attributeSources([hours, prices, team], answer, 3)).toEqual([{ title: 'Opening hours', url: '/hours' }]);
  });

  it('lists the price source for a price answer', () => {
    expect(attributeSources([hours, prices, team], 'Teeth whitening is $250.', 3)).toEqual([{ title: 'Prices', url: '/prices' }]);
  });

  it('gives no source to small talk', () => {
    expect(attributeSources([hours, prices, team], 'Hello! How can I help you today?', 3)).toEqual([]);
  });

  it('gives no source for a word that every chunk contains', () => {
    const clinic = [
      chunk('a', 'About', 'Our clinic is in Chernivtsi.', '/a'),
      chunk('b', 'Services', 'The clinic offers dental care.', '/b'),
      chunk('c', 'Pricing', 'Clinic prices are listed on the page.', '/c'),
    ];
    // "clinic" appears in all three, so it cannot tell them apart; "welcomes" and "you" match nothing.
    expect(attributeSources(clinic, 'Our clinic welcomes you.', 3)).toEqual([]);
  });

  it('matches a Ukrainian phone number against an English answer', () => {
    const phone = chunk('k', 'Контакти', 'Телефон інституту: +38 (0372) 54-71-73.', '/kontakty/', 'contact');
    expect(attributeSources([phone, team], 'You can call +38 0372 547173.', 3)).toEqual([{ title: 'Контакти', url: '/kontakty/' }]);
  });

  it('matches an inflected Ukrainian word through its shared stem', () => {
    const address = chunk('a', 'Адреса', 'Адреса: вул. Сторожинецька, 101', '/adresa/');
    expect(attributeSources([address], 'Інститут на Сторожинецькій вулиці', 3)).toEqual([{ title: 'Адреса', url: '/adresa/' }]);
  });

  it('returns nothing for an empty answer', () => {
    expect(attributeSources([hours, prices], '', 3)).toEqual([]);
  });
});
