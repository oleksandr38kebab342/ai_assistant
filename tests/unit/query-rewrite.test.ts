import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../../src/chat/history.js';
import { rewriteForSearch } from '../../src/chat/rewrite.js';
import { ChatService, type ChatServiceOptions } from '../../src/chat/service.js';
import { getLocale } from '../../src/locale/index.js';
import type { ChatMessage, LlmClient } from '../../src/llm/types.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';

const hostel: RetrievedChunk = {
  id: 'c1',
  dense: 0.9,
  text: 'Гуртожиток розташований на вулиці Університетській, 19.',
  title: 'Гуртожиток',
  source: '/hostel/',
  sourceType: 'page',
  documentId: 'doc-c1',
  chunkIndex: 0,
};

const isRewrite = (messages: ChatMessage[]) => messages[0]!.content.startsWith("You turn a website visitor's message");

/**
 * A model that rewrites by a fixed table and answers every other call. `rewrites` maps the visitor's
 * wording to the search wording; a missing entry makes the rewrite call fail.
 */
class StubLlm {
  rewriteCalls: string[] = [];
  answerCalls: ChatMessage[][] = [];
  model = 'fake';
  load = { active: 0, waiting: 0 };
  constructor(private readonly rewrites: Record<string, string>) {}
  async *events(messages: ChatMessage[]) {
    if (isRewrite(messages)) {
      const question = messages[1]!.content;
      this.rewriteCalls.push(question);
      const rewritten = this.rewrites[question];
      if (rewritten === undefined) throw new Error('model unavailable');
      yield { text: rewritten, done: true as const, promptTokens: 1, completionTokens: 1 };
      return;
    }
    this.answerCalls.push(messages);
    yield { text: 'Гуртожиток на вулиці Університетській, 19.', done: true as const, promptTokens: 10, completionTokens: 5 };
  }
  async health() {
    return { ok: true, modelAvailable: true };
  }
}

/** A Ukrainian site whose index holds the words in `indexed`. */
function site(rewrites: Record<string, string>, indexed: string[], options: Partial<ChatServiceOptions> = {}) {
  const llm = new StubLlm(rewrites);
  const searched: string[] = [];
  const retriever = {
    retrieve: async (queries: (string | { text: string })[]) => {
      searched.push(...queries.map((q) => (typeof q === 'string' ? q : q.text)));
      return { chunks: [hostel], embeddingMs: 0, searchMs: 0 };
    },
    hasLexicalMatch: async (queries: string[]) => queries.some((q) => indexed.some((w) => q.toLowerCase().includes(w))),
  } as unknown as Retriever;
  const chat = new ChatService(retriever, llm as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Інститут',
    locale: 'uk',
    maxContextTokens: 4000,
    numCtx: 8192,
    maxAnswerTokens: 500,
    injectionGuard: true,
    topicFromData: 'queue',
    rewriteQueries: true,
    ...options,
  });
  return { chat, llm, searched };
}

describe('the search wording is rewritten in the site language', () => {
  it('searches a question in another language in the site language, and answers the visitor’s own words', async () => {
    const { chat, llm, searched } = site({ 'Where is the dormitory?': 'Де знаходиться гуртожиток?' }, ['гуртожит']);
    const { response } = await chat.answer('Where is the dormitory?');
    expect(searched).toContain('Де знаходиться гуртожиток?');
    // The visitor's own words are searched too: the multilingual embedding covers a missed translation.
    expect(searched).toContain('Where is the dormitory?');
    expect(llm.answerCalls).toHaveLength(1);
    expect(llm.answerCalls[0]!.at(-1)!.content).toContain('Question: Where is the dormitory?');
    expect(response.sources).toEqual([{ title: 'Гуртожиток', url: '/hostel/' }]);
  });

  it('checks the data in any language: a translated question with no word in the data is not sent to the model', async () => {
    const { chat, llm } = site({ 'How do I bake a cake?': 'Як спекти торт?' }, ['гуртожит'], { topicFromData: 'refuse' });
    const { response } = await chat.answer('How do I bake a cake?');
    expect(response.answer).toBe(getLocale('en').chat.notInMaterials);
    expect(llm.rewriteCalls).toEqual(['How do I bake a cake?']);
    expect(llm.answerCalls).toHaveLength(0);
  });

  it('fixes a typo in the site language when the words as typed are not in the data', async () => {
    const { chat, llm, searched } = site({ 'Хто дирктор?': 'Хто директор?' }, ['директор']);
    await chat.answer('Хто дирктор?');
    expect(llm.rewriteCalls).toEqual(['Хто дирктор?']);
    expect(searched).toContain('Хто директор?');
    expect(llm.answerCalls).toHaveLength(1);
  });

  it('does not rewrite a question in the site language whose words are already in the data', async () => {
    const { chat, llm } = site({}, ['гуртожит']);
    await chat.answer('Де знаходиться гуртожиток?');
    expect(llm.rewriteCalls).toEqual([]);
    expect(llm.answerCalls).toHaveLength(1);
  });

  it('refuses after the second try when the corrected wording is not in the data either', async () => {
    const { chat, llm } = site({ 'Як приготувати борщ?': 'Як приготувати борщ сьогодні?' }, ['гуртожит'], { topicFromData: 'refuse' });
    const { response } = await chat.answer('Як приготувати борщ?');
    expect(response.answer).toBe(getLocale('uk').chat.notInMaterials);
    expect(llm.answerCalls).toHaveLength(0);
  });

  it('a failed rewrite lets a foreign question through with the visitor’s words', async () => {
    const { chat, llm, searched } = site({}, ['гуртожит']);
    await chat.answer('Where is the dormitory?');
    expect(llm.answerCalls).toHaveLength(1);
    expect(searched).toContain('Where is the dormitory?');
  });

  it('continues a follow-up from the previous question’s search wording, not its foreign original', async () => {
    const { chat, searched } = site(
      { 'Where is the dormitory?': 'Де знаходиться гуртожиток?', 'And on Saturday?': 'А в суботу?' },
      ['гуртожит'],
    );
    const first = await chat.answer('Where is the dormitory?');
    searched.length = 0;
    await chat.answer('And on Saturday?', first.response.conversation_id);
    expect(searched.some((q) => q.includes('Де знаходиться гуртожиток?') && q.includes('А в суботу?'))).toBe(true);
  });

  it('makes no rewrite call when the site turns rewriting off', async () => {
    const { chat, llm } = site({ 'Where is the dormitory?': 'Де знаходиться гуртожиток?' }, ['гуртожит'], { rewriteQueries: false });
    await chat.answer('Where is the dormitory?');
    expect(llm.rewriteCalls).toEqual([]);
  });
});

describe('rewriteForSearch', () => {
  const answering = (text: string) => ({
    async *events() {
      yield { text, done: true as const, promptTokens: 1, completionTokens: 1 };
    },
  });

  it('keeps the first line only, without quotes or a label', async () => {
    expect(await rewriteForSearch(answering('Query: «Хто директор?»\nThis is the query.'), 'Хто дирктор?', 'Ukrainian')).toBe('Хто директор?');
  });

  it('ignores an answer instead of a query, and a wording that did not change', async () => {
    expect(await rewriteForSearch(answering('x'.repeat(200)), 'Хто?', 'Ukrainian')).toBeUndefined();
    expect(await rewriteForSearch(answering('хто директор?'), 'Хто директор?', 'Ukrainian')).toBeUndefined();
  });

  it('stops reading once the first line is complete', async () => {
    let chunks = 0;
    const streaming = {
      async *events() {
        for (const text of ['Хто ', 'директор?', '\nМодель ', 'пояснює ', 'далі']) {
          chunks++;
          yield { text, done: false as const };
        }
      },
    };
    expect(await rewriteForSearch(streaming, 'Хто дирктор?', 'Ukrainian')).toBe('Хто директор?');
    expect(chunks).toBe(3);
  });
});
