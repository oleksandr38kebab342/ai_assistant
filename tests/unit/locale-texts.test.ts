import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { env } from '../../src/config/env.js';
import { toApiError } from '../../src/http/errors.js';
import { getLocale } from '../../src/locale/index.js';
import { LlmError } from '../../src/llm/errors.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { RetrievedChunk, Retriever } from '../../src/rag/retrieval.js';
import { parseSiteConfig } from '../../src/site/config.js';
import { slicesOf } from './support/slices.js';

const CYRILLIC = /\p{Script=Cyrillic}/u;

const contacts: RetrievedChunk = {
  id: '1',
  dense: 0.86,
  text: 'Office: Main street 1. Phone: +1 555 0100.',
  title: 'Contacts',
  source: '/contacts/',
  sourceType: 'contact',
  documentId: 'contacts',
  chunkIndex: 0,
};

const retriever = { retrieve: async () => ({ chunks: [contacts], embeddingMs: 1, searchMs: 1 }) } as unknown as Retriever;
const repository = { countPoints: async () => 42 } as unknown as KnowledgeRepository;

/** A model that answers with `answer`; when `gate` is given, it waits for it before answering. */
function modelAnswering(answer: string, gate?: { started: () => void; hold: Promise<void> }): LlmClient {
  return {
    model: 'fake',
    async *events() {
      gate?.started();
      if (gate) await gate.hold;
      yield { text: answer, done: true as const, promptTokens: 1, completionTokens: 1 };
    },
    async health() {
      return { ok: true, modelAvailable: true };
    },
  } as unknown as LlmClient;
}

function chatFor(locale: string | undefined, llm: LlmClient): ChatService {
  return new ChatService(retriever, llm, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Test',
    locale,
    maxContextTokens: 4000,
    numCtx: 8192,
    maxAnswerTokens: 500,
  });
}

describe('toApiError follows the site language', () => {
  it('answers an English site in English', () => {
    const { status, body } = toApiError(new LlmError('busy', 'busy'), 'en');
    expect(status).toBe(503);
    expect(body).toEqual({ error: 'llm_busy', message: getLocale('en').errors.llm_busy });
    expect(body.message).not.toMatch(CYRILLIC);
  });

  it('answers in Ukrainian by default', () => {
    expect(toApiError(new LlmError('busy', 'busy')).body.message).toBe(getLocale('uk').errors.llm_busy);
    expect(toApiError(new LlmError('busy', 'busy')).body.message).toContain('багато запитів');
  });

  it('keeps codes and statuses whatever the language', () => {
    const cases = [
      ['aborted', 499, 'client_closed'],
      ['timeout', 504, 'llm_timeout'],
      ['unavailable', 503, 'llm_unavailable'],
      ['busy', 503, 'llm_busy'],
    ] as const;
    for (const language of ['uk', 'en', 'de']) {
      for (const [kind, status, error] of cases) {
        const res = toApiError(new LlmError('x', kind), language);
        expect(res.status, `${language}/${kind}`).toBe(status);
        expect(res.body.error, `${language}/${kind}`).toBe(error);
      }
    }
  });

  it('takes the primary language of a locale tag', () => {
    expect(toApiError(new LlmError('x', 'timeout'), 'en-GB').body.message).toBe(getLocale('en').errors.llm_timeout);
  });

  it('falls back to English for a language without a bundle', () => {
    expect(toApiError(new LlmError('x', 'timeout'), 'ceb').body.message).toBe(getLocale('en').errors.llm_timeout);
  });

  it('maps search and unknown failures to the site language', () => {
    expect(toApiError(new Error('qdrant is down'), 'de').body).toEqual({
      error: 'search_unavailable',
      message: getLocale('de').errors.search_unavailable,
    });
    expect(toApiError(new Error('boom'), 'de').body).toEqual({
      error: 'internal_error',
      message: getLocale('de').errors.internal_error,
    });
  });
});

describe('chat answers follow the site language', () => {
  it('returns the English empty-answer text for an English site', async () => {
    const { response } = await chatFor('en', modelAnswering('')).answer('Where is the office?');
    expect(response.answer).toBe(getLocale('en').chat.emptyAnswer);
    expect(response.answer).not.toMatch(CYRILLIC);
  });

  it('returns the Ukrainian empty-answer text for a Ukrainian site', async () => {
    const { response } = await chatFor(undefined, modelAnswering('')).answer('Де знаходиться інститут?');
    expect(response.answer).toBe(getLocale('uk').chat.emptyAnswer);
  });
});

describe('HTTP texts follow the site language', () => {
  let app: FastifyInstance | undefined;
  const englishSite = parseSiteConfig({ id: 'test', name: 'Test', locale: 'en' });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('writes the rate-limit message in the site language', async () => {
    app = await buildApp({
      ...slicesOf({ ...env, SERVE_SITE_DIR: undefined, RATE_LIMIT_PER_MINUTE: 1 }),
      retriever,
      chat: chatFor('en', modelAnswering('Answer.')),
      llm: modelAnswering('Answer.'),
      repository,
      site: englishSite,
      logger: false,
    });
    const payload = { message: 'Where is the office?' };
    await app.inject({ method: 'POST', url: '/api/ai/chat', payload });
    const res = await app.inject({ method: 'POST', url: '/api/ai/chat', payload });
    expect(res.statusCode).toBe(429);
    expect(res.json().message).toMatch(/^Too many requests\. Please try again in \d+ s\.$/);
    expect(res.json().message).not.toMatch(CYRILLIC);
  });

  it('tells a second concurrent request from the same address in the site language', async () => {
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const llm = modelAnswering('Answer.', { started, hold });
    app = await buildApp({
      ...slicesOf({ ...env, SERVE_SITE_DIR: undefined, RATE_LIMIT_PER_MINUTE: 50, CLIENT_MAX_INFLIGHT: 1 }),
      retriever,
      chat: chatFor('en', llm),
      llm,
      repository,
      site: englishSite,
      logger: false,
    });
    const payload = { message: 'Where is the office?' };
    const first = app.inject({ method: 'POST', url: '/api/ai/chat', payload });
    await begun;
    const second = await app.inject({ method: 'POST', url: '/api/ai/chat', payload });
    expect(second.statusCode).toBe(429);
    expect(second.json()).toEqual({ error: 'client_busy', message: getLocale('en').errors.client_busy });
    release();
    expect((await first).statusCode).toBe(200);
  });
});
