import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService, type ChatServiceOptions } from '../../src/chat/service.js';
import { getLocale } from '../../src/locale/index.js';
import type { ChatMessage, LlmClient } from '../../src/llm/types.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';

const found: RetrievedChunk = {
  id: 'c1',
  dense: 0.9,
  text: 'Гуртожиток розташований на вулиці Університетській.',
  title: 'Гуртожиток',
  source: '/hostel/',
  sourceType: 'page',
  documentId: 'doc-c1',
  chunkIndex: 0,
};

class StubLlm {
  calls: ChatMessage[][] = [];
  model = 'fake';
  async *events(messages: ChatMessage[]) {
    this.calls.push(messages);
    yield { text: 'Гуртожиток на вулиці Університетській.', done: true as const, promptTokens: 10, completionTokens: 5 };
  }
  async health() {
    return { ok: true, modelAvailable: true };
  }
}

/**
 * A site whose index holds the given words. `lookups` records every set of queries the check sent,
 * so a test can see that a follow-up is checked together with the question it continues.
 */
function site(indexed: string[] | 'fails', options: Partial<ChatServiceOptions> = {}) {
  const llm = new StubLlm();
  const lookups: string[][] = [];
  const queued: string[] = [];
  const retriever = {
    retrieve: async () => ({ chunks: [found], embeddingMs: 0, searchMs: 0 }),
    hasLexicalMatch: async (queries: string[]) => {
      lookups.push(queries);
      if (indexed === 'fails') throw new Error('qdrant unreachable');
      return queries.some((q) => indexed.some((word) => q.toLowerCase().includes(word)));
    },
  } as unknown as Retriever;
  const chat = new ChatService(retriever, llm as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Інститут',
    locale: 'uk',
    maxContextTokens: 4000,
    numCtx: 8192,
    maxAnswerTokens: 500,
    injectionGuard: true,
    topicFromData: 'queue',
    onUnanswered: (question) => {
      queued.push(question);
      return true;
    },
    ...options,
  });
  return { chat, llm, lookups, queued, retriever };
}

describe('the site data decides what is on topic (topicFromData)', () => {
  const declining = (chat: ChatService) => {
    (chat as unknown as { llm: { events: () => AsyncGenerator<object> } }).llm.events = async function* () {
      yield { text: 'NO_ANSWER: У матеріалах сайту цього немає.', done: true, promptTokens: 1, completionTokens: 1 };
    };
  };

  // A typo the rewrite did not fix must still reach the model: refusing it looks like the site knows nothing.
  it('by default still asks the model about a question with no word in the data', async () => {
    const { chat, llm } = site(['гуртожит']);
    await chat.answer('Хто дирктор?');
    expect(llm.calls).toHaveLength(1);
  });

  it('by default does not queue such a question for the admin when the model finds nothing', async () => {
    const { chat, queued } = site(['гуртожит']);
    declining(chat);
    await chat.answer('Як приготувати борщ?');
    expect(queued).toEqual([]);
  });

  it('still queues an unanswered question whose words are in the data: the site may lack that page', async () => {
    const { chat, queued } = site(['гуртожит']);
    declining(chat);
    await chat.answer('Скільки коштує гуртожиток?');
    expect(queued).toEqual(['Скільки коштує гуртожиток?']);
  });

  it('in refuse mode answers a question with no word in the data without the model, and does not queue it', async () => {
    const { chat, llm, queued } = site(['гуртожит'], { topicFromData: 'refuse' });
    const { response } = await chat.answer('Як приготувати борщ?');
    expect(response.answer).toBe(getLocale('uk').chat.notInMaterials);
    expect(response.sources).toEqual([]);
    expect(llm.calls).toHaveLength(0);
    expect(queued).toEqual([]);
  });

  it('asks the model when a word of the question is in the data, with no topic list configured', async () => {
    const { chat, llm } = site(['гуртожит']);
    await chat.answer('Де знаходиться гуртожиток?');
    expect(llm.calls).toHaveLength(1);
  });

  it('checks a follow-up together with the question it continues', async () => {
    const { chat, llm, lookups } = site(['гуртожит']);
    const first = await chat.answer('Де знаходиться гуртожиток?');
    await chat.answer('А в суботу?', first.response.conversation_id);
    expect(lookups.at(-1)!.some((q) => q.includes('гуртожиток'))).toBe(true);
    expect(llm.calls).toHaveLength(2);
  });

  it('leaves a question in another language to the model: it shares no words with the index by nature', async () => {
    const { chat, llm } = site(['гуртожит']);
    await chat.answer('Where is the dormitory?');
    expect(llm.calls).toHaveLength(1);
  });

  it('lets small talk through without a lookup', async () => {
    const { chat, lookups } = site([]);
    await chat.answer('Привіт!');
    expect(lookups).toEqual([]);
  });

  it('lets the question through when the lookup fails', async () => {
    const { chat, llm } = site('fails');
    await chat.answer('Як приготувати борщ?');
    expect(llm.calls).toHaveLength(1);
  });

  it('is off when the site turns it off', async () => {
    const { chat, llm, lookups } = site([], { topicFromData: 'off' });
    await chat.answer('Як приготувати борщ?');
    expect(lookups).toEqual([]);
    expect(llm.calls).toHaveLength(1);
  });

  it('queues an unanswered French question without ending the French answer in an English note', async () => {
    const { chat, queued } = site([]);
    (chat as unknown as { llm: { events: () => AsyncGenerator<object> } }).llm.events = async function* () {
      yield { text: "NO_ANSWER: Cette information n'est pas disponible.", done: true, promptTokens: 1, completionTokens: 1 };
    };
    const { response } = await chat.answer('Quels sont les programmes de master proposés par l’institut ?');
    expect(queued).toHaveLength(1);
    expect(response.answer).not.toContain(getLocale('en').chat.queuedForAdmin.trim());
  });

  it('credits the chunk the model read when it answers across languages and no word is shared', async () => {
    const english: RetrievedChunk = { ...found, text: 'The contact centre answers calls from eight in the morning until six in the evening.', title: 'Contact us', source: '/contact/' };
    const llm = new StubLlm();
    const retriever = { retrieve: async () => ({ chunks: [english], embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
    const chat = new ChatService(retriever, llm as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
      siteName: 'Riverside',
      locale: 'en',
      maxContextTokens: 4000,
      numCtx: 8192,
      maxAnswerTokens: 500,
    });
    const { response } = await chat.answer('Коли працює контактний центр?');
    expect(response.sources).toEqual([{ title: 'Contact us', url: '/contact/' }]);
  });

  it('does not credit a chunk in the answer language that the answer shares nothing with', async () => {
    const { chat, retriever } = site(['гуртожит'], { topicFromData: 'off' });
    const unrelated: RetrievedChunk = { ...found, text: 'Бібліотека відкрита щодня з дев’ятої години.', title: 'Бібліотека', source: '/library/' };
    retriever.retrieve = async () => ({ chunks: [unrelated], embeddingMs: 0, searchMs: 0 }) as unknown as Awaited<ReturnType<Retriever['retrieve']>>;
    const { response } = await chat.answer('Де знаходиться гуртожиток?');
    expect(response.sources).toEqual([]);
  });

  it('a configured topic keyword still counts, even before the data has it', async () => {
    const { chat, llm } = site([], { topics: ['борщ'] });
    await chat.answer('Як приготувати борщ?');
    expect(llm.calls).toHaveLength(1);
  });
});
