import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { env } from '../../src/config/env.js';
import { slicesOf } from './support/slices.js';
import { LlmError } from '../../src/llm/errors.js';
import type { ChatMessage, LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';

/** The admin token the search endpoint accepts in x-admin-token; the anonymous caller has none. */
const SEARCH_TOKEN = 'search-token';
const adminHeaders = { 'x-admin-token': SEARCH_TOKEN };

const contacts: RetrievedChunk = {
  id: '1',
  dense: 0.86,
  text: 'Адреса: вул. Сторожинецька, 101. Тел: +38 (0372) 54-71-73.',
  title: 'Контакти',
  source: '/pro-instytut/kontakty/',
  sourceType: 'contact',
  documentId: 'pro-instytut/kontakty',
  chunkIndex: 0,
};

class FakeLlm {
  calls: ChatMessage[][] = [];
  failure?: LlmError;
  /** When set, generation blocks until the test resolves it. */
  hold?: Promise<void>;
  answer = 'Інститут розташований на вул. Сторожинецька, 101. Телефон: +38 (0372) 54-71-73.';
  model = 'fake';

  async *events(messages: ChatMessage[]) {
    this.calls.push(messages);
    if (this.hold) await this.hold;
    if (this.failure) throw this.failure;
    const parts = this.answer.split(/(?<= )/);
    for (const text of parts.slice(0, -1)) yield { text, done: false as const };
    yield { text: parts.at(-1)!, done: true as const, promptTokens: 100, completionTokens: parts.length };
  }

  async health() {
    return { ok: true, modelAvailable: true };
  }
}

describe('HTTP API', () => {
  let app: FastifyInstance;
  let llm: FakeLlm;
  let queries: string[][];
  /** What the retriever returns; a test swaps it to check how a particular chunk is shown. */
  let found: RetrievedChunk[];

  beforeEach(async () => {
    llm = new FakeLlm();
    queries = [];
    found = [contacts];
    const retriever = {
      retrieve: async (q: unknown[]) => {
        queries.push(q as never);
        return { chunks: found, embeddingMs: 1, searchMs: 1 };
      },
    } as unknown as Retriever;
    const chat = new ChatService(retriever, llm as unknown as LlmClient, new ConversationStore(10, 60_000), (t) => t.length, {
      siteName: 'Test',
      maxContextTokens: 4000,
      numCtx: 8192,
      maxAnswerTokens: 500,
      injectionGuard: true,
    });
    const repository = { countPoints: async () => 42 } as unknown as KnowledgeRepository;
    const slices = slicesOf({ ...env, SERVE_SITE_DIR: undefined, RATE_LIMIT_PER_MINUTE: 5 });
    app = await buildApp({
      ...slices,
      adminConfig: { ...slices.adminConfig, token: SEARCH_TOKEN, allowToken: true },
      retriever,
      chat,
      llm: llm as unknown as LlmClient,
      repository,
      logger: false,
    });
  });

  afterEach(() => app.close());

  const post = (url: string, payload: unknown, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url, payload: payload as object, headers });

  it('answers with sources and a conversation id', async () => {
    const res = await post('/api/ai/chat', { message: 'Де знаходиться інститут?' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.answer).toContain('Сторожинецька');
    expect(body.conversation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.sources).toEqual([{ title: 'Контакти', url: '/pro-instytut/kontakty/' }]);
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('keeps dialog history and searches follow-ups with the previous question', async () => {
    const first = (await post('/api/ai/chat', { message: 'Розкажи про контакти' })).json();
    await post('/api/ai/chat', { message: 'А телефон?', conversation_id: first.conversation_id });
    // the follow-up names its own topic, so it is searched on its own and with the previous turn.
    // queries[0,1] are the first turn (general + manual search), [2] the follow-up's general search.
    expect(queries[2]).toEqual([
      { text: 'А телефон?', weight: 1 },
      { text: 'Розкажи про контакти\nА телефон?', weight: 0.6 },
    ]);
    const messages = llm.calls[1]!;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(messages[1]!.content).toBe('Розкажи про контакти');
    expect(messages[3]!.content).toContain('<context>');
  });

  it('puts retrieved context only into the last user message, after the system rules', async () => {
    await post('/api/ai/chat', { message: 'Телефон?' });
    const [system, user] = llm.calls[0]!;
    expect(system!.content).toMatch(/Use facts only from the <context> block/);
    expect(user!.content).toMatch(/^<context>[\s\S]*<\/context>\n\nQuestion: Телефон\?$/);
  });

  // The visitor reads these texts, so they come from the locale bundle, not from the schema.
  it.each([
    [{ message: '   ' }, 'Введіть, будь ласка, питання.'],
    [{ message: 'Що '.repeat(env.MAX_MESSAGE_CHARS) }, `Питання задовге: не більше ${env.MAX_MESSAGE_CHARS} символів.`],
    [{ message: 'привіт', conversation_id: 'not-a-uuid' }, 'Цю розмову вже не можна продовжити. Почніть, будь ласка, нову.'],
    [{}, 'Не вдалося прочитати запит. Спробуйте ще раз.'],
  ])('rejects invalid input %# with a text for the visitor', async (payload, text) => {
    const res = await post('/api/ai/chat', payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_request', message: text });
  });

  it('answers a validation error in the language of the question', async () => {
    const res = await post('/api/ai/chat', { message: 'Where is the office?', conversation_id: 'not-a-uuid' });
    expect(res.json().message).toBe('This conversation can no longer be continued. Please start a new one.');
  });

  it('turns malformed JSON into a text for the visitor, not the parser message', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { 'content-type': 'application/json' }, payload: '{"message": ' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_request', message: 'Не вдалося прочитати запит. Спробуйте ще раз.' });
  });

  it('maps LLM failures to user-friendly errors', async () => {
    llm.failure = new LlmError('timeout', 'timeout');
    expect((await post('/api/ai/chat', { message: 'питання' })).statusCode).toBe(504);
    llm.failure = new LlmError('down', 'unavailable');
    const res = await post('/api/ai/chat', { message: 'питання' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'llm_unavailable' });
  });

  // Load shedding is expected behaviour, so it must not be logged as a fault with a stack trace.
  it('reports an overloaded model as llm_busy on both endpoints', async () => {
    llm.failure = new LlmError('Too many answers are being generated at once', 'busy');

    const plain = await post('/api/ai/chat', { message: 'питання' });
    expect(plain.statusCode).toBe(503);
    expect(plain.json()).toMatchObject({ error: 'llm_busy' });
    expect(plain.json().message).toContain('багато запитів');

    const streamed = await post('/api/ai/chat/stream', { message: 'питання' });
    expect(streamed.body).toContain('event: error');
    expect(streamed.body).toContain('llm_busy');
  });

  it('streams the answer as server-sent events', async () => {
    const res = await post('/api/ai/chat/stream', { message: 'Де знаходиться інститут?' });
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = [...res.body.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => ({ event: m[1], data: JSON.parse(m[2]!) }));
    expect(events[0]!.event).toBe('start');
    expect(events.filter((e) => e.event === 'token').map((e) => e.data.text).join('')).toBe(llm.answer);
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { answer: llm.answer, sources: [{ title: 'Контакти' }] } });
  });

  it('never streams text that the output guards suppress', async () => {
    llm.answer = 'Аргентина виграла чемпіонат світу з футболу 2022 року.';
    const res = await post('/api/ai/chat/stream', { message: 'Хто виграв чемпіонат світу?' });
    const events = [...res.body.matchAll(/event: (\w+)\ndata: (.*)\n\n/g)].map((m) => ({ event: m[1], data: JSON.parse(m[2]!) }));
    const joined = events.filter((e) => e.event === 'token').map((e) => e.data.text).join('');
    const done = events.at(-1)!.data as { answer: string };
    expect(joined).not.toContain('Аргентина');
    expect(done.answer).not.toContain('Аргентина');
    expect(joined).toBe(done.answer);
    llm.answer = 'Інститут розташований на вул. Сторожинецька, 101. Телефон: +38 (0372) 54-71-73.';
  });

  it('lets one address run only one generation at a time', async () => {
    let release!: () => void;
    llm.hold = new Promise<void>((r) => {
      release = r;
    });
    const first = post('/api/ai/chat', { message: 'перше питання' });
    await new Promise((r) => setTimeout(r, 20));

    const second = await post('/api/ai/chat', { message: 'друге питання' });
    expect(second.statusCode).toBe(429);
    expect(second.json()).toMatchObject({ error: 'client_busy' });

    llm.hold = undefined;
    release();
    expect((await first).statusCode).toBe(200);
  });

  it('admits more than three visitors instead of refusing the fourth', async () => {
    let release!: () => void;
    llm.hold = new Promise<void>((r) => {
      release = r;
    });
    const ips = ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4', '198.51.100.5'];
    const requests = ips.map((remoteAddress) =>
      app.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'питання' }, remoteAddress }),
    );
    await new Promise((r) => setTimeout(r, 50));

    llm.hold = undefined;
    release();
    const results = await Promise.all(requests);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
  });

  it('reports stream errors as an error event', async () => {
    llm.failure = new LlmError('down', 'unavailable');
    const res = await post('/api/ai/chat/stream', { message: 'питання' });
    expect(res.body).toContain('event: error');
    expect(res.body).toContain('llm_unavailable');
  });

  it('rate-limits clients', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await post('/api/ai/search', { query: 'контакти' }, adminHeaders)).statusCode);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
    expect(codes[5]).toBe(429);
  });

  it('returns search results in the documented format', async () => {
    const res = await post('/api/ai/search', { query: 'контакти', top_k: 3 }, adminHeaders);
    expect(res.json().results[0]).toMatchObject({ title: 'Контакти', source: '/pro-instytut/kontakty/', dense: 0.86, lexical: null });
  });

  describe('search access', () => {
    it('refuses an anonymous caller with 401', async () => {
      const res = await post('/api/ai/search', { query: 'контакти' });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'unauthorized', message: 'Пошук доступний лише адміністратору.' });
    });

    it('answers the admin token and masks e-mail and phone numbers in the text', async () => {
      found = [{ ...contacts, text: 'Пишіть anna.k@example.com або телефонуйте +380671112233 у приймальну.' }];
      const res = await post('/api/ai/search', { query: 'контакти' }, adminHeaders);
      expect(res.statusCode).toBe(200);
      const text: string = res.json().results[0].text;
      expect(text).not.toContain('anna.k@example.com');
      expect(text).not.toContain('+380671112233');
      expect(text).toContain('[email]');
      expect(text).toContain('[phone]');
    });

    it('cuts a long excerpt to 300 characters and marks the cut', async () => {
      found = [{ ...contacts, text: 'слово '.repeat(200) }];
      const res = await post('/api/ai/search', { query: 'контакти' }, adminHeaders);
      const text: string = res.json().results[0].text;
      expect(text.length).toBeLessThanOrEqual(301);
      expect(text.endsWith('…')).toBe(true);
    });
  });

  it('reports health', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ai/health' });
    expect(res.json()).toMatchObject({ status: 'ok', qdrant: { points: 42 } });
  });
});
