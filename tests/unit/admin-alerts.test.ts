import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { AlertStore, MAX_DESTINATIONS } from '../../src/alerts/store.js';
import type { TelegramResult, TelegramSender } from '../../src/alerts/telegram.js';
import { parseEnv } from '../../src/config/env.js';
import { slicesOf } from './support/slices.js';
import { ALERT_KINDS, ALERT_LABELS } from '../../src/alerts/types.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';

const ADMIN = 'test-admin-token-0123456789-abcdef';
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const NEW_TOKEN = '555000111:QQHdqTcvCH1vGWJxfSeofSAs0K5PALDzzz';
const SITE = 'Тест-сайт';
const TEST_TEXT = `Тестове сповіщення від асистента «${SITE}». Якщо ви це бачите — усе налаштовано.`;
const headers = { 'x-admin-token': ADMIN, 'content-type': 'application/json' };
/** For requests with no body: a JSON content type with an empty body is refused before the route. */
const bare = { 'x-admin-token': ADMIN };
const body = (overrides: Record<string, unknown> = {}) => ({ name: 'Олександр', token: TOKEN, chatId: '42', kinds: ['question_new'], ...overrides });

interface Sent {
  token: string;
  chatId: string;
  text: string;
}

describe('admin alert routes', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: AlertStore;
  let sent: Sent[];
  let answer: TelegramResult;
  let sender: TelegramSender;

  const BROKEN = '{"destinations": [ broken';

  beforeEach(async (context) => {
    dir = mkdtempSync(join(tmpdir(), 'admin-alerts-'));
    // A test named "...broken alerts.json..." starts the server over a file that cannot be read.
    if (context.task.name.includes('broken alerts.json')) {
      mkdirSync(join(dir, 'auth'), { recursive: true });
      writeFileSync(join(dir, 'auth', 'alerts.json'), BROKEN, 'utf8');
    }
    store = new AlertStore(join(dir, 'auth', 'alerts.json'));
    sent = [];
    answer = { ok: true };
    sender = async (token, chatId, text) => {
      sent.push({ token, chatId, text });
      return answer;
    };
    const raw = {
      MANUAL_DIR: join(dir, 'manual'),
      QUARANTINE_DIR: join(dir, 'quarantine'),
      AUTH_DIR: join(dir, 'auth'),
      ADMIN_TOKEN: ADMIN,
      ALLOW_ADMIN_TOKEN: 'true',
      ADMIN_RATE_LIMIT: '1000',
    };
    const retriever = {} as Retriever;
    const llm = { model: 'fake', health: async () => ({ ok: true, modelAvailable: true }), load: { active: 0, waiting: 0 } } as unknown as LlmClient;
    const chat = new ChatService(retriever, llm, new ConversationStore(10, 60_000), (t) => t.length, {
      siteName: SITE,
      maxContextTokens: 4000,
      numCtx: 8192,
      maxAnswerTokens: 500,
    });
    app = await buildApp({
      ...slicesOf(parseEnv(raw)),
      retriever,
      chat,
      llm,
      repository: { countPoints: async () => 1 } as unknown as KnowledgeRepository,
      admin: {
        indexer: { indexOne: async () => undefined, removeDocument: async () => 1 } as never,
        pdf: { maxPages: 10 },
        html: { contentSelectors: ['main', 'body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
        alerts: { store, send: (...args) => sender(...args), siteName: SITE },
      },
      logger: false,
    });
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (overrides: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/api/admin/alerts', headers, payload: body(overrides) });

  it('refuses every alert route without the admin token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/alerts' });
    expect(res.statusCode).toBe(401);
    const post = await app.inject({ method: 'POST', url: '/api/admin/alerts', payload: body() });
    expect(post.statusCode).toBe(401);
    expect(store.list()).toEqual([]);
  });

  it('lists the kinds with the server’s labels, and no destinations yet', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/alerts', headers: bare });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      kinds: ALERT_KINDS.map((kind) => ({ kind, label: ALERT_LABELS[kind] })),
      destinations: [],
      fileError: null,
    });
  });

  it('with a broken alerts.json: the list says why, every change answers 503 before any lookup, the file is kept', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/admin/alerts', headers: bare });
    expect(list.statusCode).toBe(200);
    expect(list.json().destinations).toEqual([]);
    expect(list.json().fileError).toMatch(/пошкоджений/);

    const replies = [
      await create(),
      await app.inject({ method: 'PUT', url: '/api/admin/alerts/abc', headers, payload: { name: 'x' } }),
      await app.inject({ method: 'DELETE', url: '/api/admin/alerts/abc', headers: bare }),
      await app.inject({ method: 'POST', url: '/api/admin/alerts/abc/test', headers, payload: {} }),
    ];
    for (const res of replies) {
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('alerts_file_broken');
    }
    expect(sent).toEqual([]);
    expect(readFileSync(join(dir, 'auth', 'alerts.json'), 'utf8')).toBe(BROKEN);
  });

  it('adds a destination with 201; the token is stored in full and never returned', async () => {
    const res = await create({ kinds: ['question_new', 'llm_all_failed'], enabled: false });
    expect(res.statusCode).toBe(201);
    const destination = res.json().destination as { id: string; tokenMasked: string; enabled: boolean; kinds: string[] };
    expect(destination).toMatchObject({ name: 'Олександр', chatId: '42', enabled: false, tokenMasked: '…' + TOKEN.slice(-4) });
    expect(destination.kinds).toEqual(['llm_all_failed', 'question_new']);
    expect(res.body).not.toContain(TOKEN);
    expect(store.get(destination.id)?.token).toBe(TOKEN);
    expect(readFileSync(join(dir, 'auth', 'alerts.json'), 'utf8')).toContain(TOKEN);

    const listed = await app.inject({ method: 'GET', url: '/api/admin/alerts', headers });
    expect(listed.body).not.toContain(TOKEN);
    expect(listed.json().destinations).toHaveLength(1);
  });

  it('accepts a group id, a channel name and an empty kinds list', async () => {
    expect((await create({ chatId: '-1001234567890', kinds: [] })).statusCode).toBe(201);
    expect((await create({ chatId: '@team_channel', kinds: [] })).statusCode).toBe(201);
  });

  it('refuses bad input with a Ukrainian message, and does not echo the token back', async () => {
    const cases: Record<string, unknown>[] = [
      { token: 'bad-token-value' },
      { token: '123:short' },
      { chatId: 'abc' },
      { chatId: '@ab' },
      { kinds: ['nope'] },
      { name: '' },
      { name: 'x'.repeat(61) },
    ];
    for (const overrides of cases) {
      const res = await create(overrides);
      expect(res.statusCode, JSON.stringify(overrides)).toBe(400);
      const json = res.json() as { error: string; message: string };
      expect(json.error).toBe('invalid_request');
      expect(json.message.length).toBeGreaterThan(0);
      expect(res.body).not.toContain('bad-token-value');
    }
    expect(store.list()).toEqual([]);
  });

  it('answers 409 for the eleventh destination', async () => {
    for (let i = 0; i < MAX_DESTINATIONS; i++) store.add({ name: `d${i}`, token: TOKEN, chatId: '42', kinds: [] });
    const res = await create();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'limit_reached' });
    expect(store.list()).toHaveLength(MAX_DESTINATIONS);
  });

  it('an update without a token keeps the stored one and its mask', async () => {
    const created = (await create()).json().destination as { id: string; tokenMasked: string };
    const res = await app.inject({ method: 'PUT', url: `/api/admin/alerts/${created.id}`, headers, payload: { name: 'Новий', token: '' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().destination).toMatchObject({ name: 'Новий', tokenMasked: created.tokenMasked });
    expect(store.get(created.id)?.token).toBe(TOKEN);
  });

  it('an update with a new token changes the stored token and the mask', async () => {
    const created = (await create()).json().destination as { id: string };
    const res = await app.inject({ method: 'PUT', url: `/api/admin/alerts/${created.id}`, headers, payload: { token: NEW_TOKEN } });
    expect(res.statusCode).toBe(200);
    expect(res.json().destination.tokenMasked).toBe('…' + NEW_TOKEN.slice(-4));
    expect(res.body).not.toContain(NEW_TOKEN);
    expect(store.get(created.id)?.token).toBe(NEW_TOKEN);
  });

  it('an update changes the kinds and the enabled flag', async () => {
    const created = (await create()).json().destination as { id: string };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/admin/alerts/${created.id}`,
      headers,
      payload: { enabled: false, kinds: ['llm_primary_failed'] },
    });
    expect(res.json().destination).toMatchObject({ enabled: false, kinds: ['llm_primary_failed'] });
  });

  it('an update of an unknown id is 404, and a bad token in an update is 400', async () => {
    const missing = await app.inject({ method: 'PUT', url: '/api/admin/alerts/0123456789abcdef', headers, payload: { name: 'x' } });
    expect(missing.statusCode).toBe(404);
    const created = (await create()).json().destination as { id: string };
    const bad = await app.inject({ method: 'PUT', url: `/api/admin/alerts/${created.id}`, headers, payload: { token: 'nope' } });
    expect(bad.statusCode).toBe(400);
    expect(store.get(created.id)?.token).toBe(TOKEN);
  });

  it('deletes a destination; a second delete is 404', async () => {
    const created = (await create()).json().destination as { id: string };
    const first = await app.inject({ method: 'DELETE', url: `/api/admin/alerts/${created.id}`, headers: bare });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true });
    const second = await app.inject({ method: 'DELETE', url: `/api/admin/alerts/${created.id}`, headers: bare });
    expect(second.statusCode).toBe(404);
  });

  it('the test route sends the fixed text with the site name and answers ok', async () => {
    const created = (await create({ chatId: '-100500' })).json().destination as { id: string };
    const res = await app.inject({ method: 'POST', url: `/api/admin/alerts/${created.id}/test`, headers: bare });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(sent).toEqual([{ token: TOKEN, chatId: '-100500', text: TEST_TEXT }]);
  });

  it('the test route answers 502 with Telegram’s reason when Telegram refuses', async () => {
    const created = (await create()).json().destination as { id: string };
    answer = { ok: false, error: 'Bad Request: chat not found' };
    const res = await app.inject({ method: 'POST', url: `/api/admin/alerts/${created.id}/test`, headers: bare });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'telegram_failed', message: 'Bad Request: chat not found' });
    expect(res.body).not.toContain(TOKEN);
  });

  it('a sender that throws is answered as a failed test, without the error text', async () => {
    const created = (await create()).json().destination as { id: string };
    sender = async () => {
      throw new Error(`https://api.telegram.org/bot${TOKEN}/sendMessage refused`);
    };
    const res = await app.inject({ method: 'POST', url: `/api/admin/alerts/${created.id}/test`, headers: bare });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain(TOKEN);
    expect(res.body).not.toContain('api.telegram.org');
  });

  it('the test route for an unknown id is 404 and sends nothing', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/alerts/0123456789abcdef/test', headers: bare });
    expect(res.statusCode).toBe(404);
    expect(sent).toEqual([]);
  });
});
