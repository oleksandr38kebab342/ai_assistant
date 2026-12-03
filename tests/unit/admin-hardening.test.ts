import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConversationStore } from '../../src/chat/history.js';
import { ChatService } from '../../src/chat/service.js';
import { env } from '../../src/config/env.js';
import { slicesOf } from './support/slices.js';
import type { KnowledgeDocument } from '../../src/knowledge/types.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';

const TOKEN = 'test-token';
const auth = { 'x-admin-token': TOKEN, 'content-type': 'application/json' };
const record = { title: 'Оплата гуртожитку', questions: ['скільки коштує гуртожиток'], answer: 'Проживання коштує 1250 грн.' };

function fakes() {
  const retriever = { retrieve: async () => ({ chunks: [], embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
  const llm = { async *events() {}, async health() { return { ok: true, modelAvailable: true }; }, get load() { return {}; } } as unknown as LlmClient;
  const chat = new ChatService(retriever, llm, new ConversationStore(10, 60_000), (t) => t.length, {
    siteName: 'Test', maxContextTokens: 4000, numCtx: 8192, maxAnswerTokens: 500,
  });
  const repository = { countPoints: async () => 1 } as unknown as KnowledgeRepository;
  return { retriever, llm, chat, repository };
}

async function makeApp(indexer: unknown, manualDir: string, maxUploadMb = 25) {
  const f = fakes();
  return buildApp({
    ...slicesOf({
      ...env,
      SERVE_SITE_DIR: undefined,
      ADMIN_TOKEN: TOKEN,
      ALLOW_ADMIN_TOKEN: true,
      MANUAL_DIR: manualDir,
      QUARANTINE_DIR: join(manualDir, 'quarantine'),
      RATE_LIMIT_PER_MINUTE: 50,
      ADMIN_RATE_LIMIT: 100,
      ADMIN_MAX_UPLOAD_MB: maxUploadMb,
    }),
    retriever: f.retriever,
    chat: f.chat,
    llm: f.llm,
    repository: f.repository,
    admin: {
      indexer: indexer as never,
      pdf: { maxPages: 10 },
      html: { contentSelectors: ['main', 'body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
    },
    logger: false,
  });
}

const goodRecord = (id: string) => ({ id, created_at: '2026-01-01T00:00:00.000Z', ...record });
const goodLink = (id: string) => ({
  id,
  url: 'https://example.com/page',
  title: 'Сторінка',
  content: 'Текст сторінки для перевірки.',
  added_at: '2026-01-01T00:00:00.000Z',
});

describe('admin panel hardening', () => {
  let app: FastifyInstance;
  let dir: string;
  let indexed: KnowledgeDocument[];
  let indexer: { indexOne: ReturnType<typeof vi.fn>; removeDocument: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'minoru-admin-hard-'));
    indexed = [];
    indexer = {
      indexOne: vi.fn(async (d: KnowledgeDocument) => void indexed.push(d)),
      removeDocument: vi.fn(async () => 1),
    };
  });
  afterEach(async () => {
    await app?.close();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('corrupt record files (item 5)', () => {
    // A broken file is listed as unreadable, not hidden: the operator can see it and delete it. The
    // loader counts it as incomplete, so until it is gone an update keeps the rest of the index.
    it('GET /api/admin/manual lists a broken file as unreadable next to the good ones', async () => {
      const recordsDir = join(dir, 'records');
      mkdirSync(recordsDir, { recursive: true });
      writeFileSync(join(recordsDir, 'rec-good.json'), JSON.stringify(goodRecord('rec-good')), 'utf8');
      writeFileSync(join(recordsDir, 'rec-broken.json'), '{"id": "rec-broken", "title": ', 'utf8');
      app = await makeApp(indexer, dir);
      const res = await app.inject({ method: 'GET', url: '/api/admin/manual', headers: auth });
      expect(res.statusCode).toBe(200);
      const records = res.json().records as { id: string; title: string; unreadable?: boolean }[];
      expect(records.map((r) => r.id).sort()).toEqual(['rec-broken', 'rec-good']);
      expect(records.find((r) => r.id === 'rec-broken')).toMatchObject({ unreadable: true, title: 'rec-broken.json — не читається' });
      expect(records.find((r) => r.id === 'rec-good')?.unreadable).toBeUndefined();
    });

    it('a broken record listed as unreadable can be deleted from the panel', async () => {
      const recordsDir = join(dir, 'records');
      mkdirSync(recordsDir, { recursive: true });
      writeFileSync(join(recordsDir, 'rec-broken.json'), '{"id": "rec-broken", "title": ', 'utf8');
      app = await makeApp(indexer, dir);
      const res = await app.inject({ method: 'DELETE', url: '/api/admin/manual/rec-broken', headers: { 'x-admin-token': TOKEN } });
      expect(res.statusCode).toBe(200);
      expect(existsSync(join(recordsDir, 'rec-broken.json'))).toBe(false);
    });

    it('GET /api/admin/links lists a broken file as unreadable next to the good ones', async () => {
      const linksDir = join(dir, 'links');
      mkdirSync(linksDir, { recursive: true });
      writeFileSync(join(linksDir, 'lnk-good.json'), JSON.stringify(goodLink('lnk-good')), 'utf8');
      writeFileSync(join(linksDir, 'lnk-broken.json'), 'not json at all', 'utf8');
      app = await makeApp(indexer, dir);
      const res = await app.inject({ method: 'GET', url: '/api/admin/links', headers: auth });
      expect(res.statusCode).toBe(200);
      const links = res.json().links as { id: string; unreadable?: boolean }[];
      expect(links.map((l) => l.id).sort()).toEqual(['lnk-broken', 'lnk-good']);
      expect(links.find((l) => l.id === 'lnk-broken')).toMatchObject({ unreadable: true });
    });
  });

  describe('upload size limit (item 6)', () => {
    it('answers 413 too_large for a file over ADMIN_MAX_UPLOAD_MB and indexes nothing', async () => {
      app = await makeApp(indexer, dir, 1);
      const boundary = '----minoruBig';
      const big = 'Прийом документів триває з 1 по 15 липня. '.repeat(Math.ceil((2 * 1024 * 1024) / 40));
      const body =
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\n${big}\r\n--${boundary}--\r\n`;
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/upload',
        headers: { 'x-admin-token': TOKEN, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body,
      });
      expect(res.statusCode).toBe(413);
      expect(res.json().error).toBe('too_large');
      expect(indexed).toHaveLength(0);
      expect(existsSync(join(dir, 'uploads')) ? readdirSync(join(dir, 'uploads')) : []).toHaveLength(0);
    });
  });

  describe('delete order keeps the index and files consistent (item 7)', () => {
    it('manual record: a failed index removal keeps the file', async () => {
      app = await makeApp(indexer, dir);
      const id = (await app.inject({ method: 'POST', url: '/api/admin/manual', headers: auth, payload: record })).json().id as string;
      indexer.removeDocument.mockRejectedValueOnce(new Error('qdrant down'));
      const res = await app.inject({ method: 'DELETE', url: `/api/admin/manual/${id}`, headers: { 'x-admin-token': TOKEN } });
      expect(res.statusCode).toBe(503);
      expect(readdirSync(join(dir, 'records'))).toEqual([`${id}.json`]);
    });

    it('uploaded file: a failed index removal keeps the file', async () => {
      const uploadsDir = join(dir, 'uploads');
      mkdirSync(uploadsDir, { recursive: true });
      writeFileSync(join(uploadsDir, 'rozklad.txt'), 'текст', 'utf8');
      app = await makeApp(indexer, dir);
      indexer.removeDocument.mockRejectedValueOnce(new Error('qdrant down'));
      const res = await app.inject({ method: 'DELETE', url: '/api/admin/uploads/rozklad.txt', headers: { 'x-admin-token': TOKEN } });
      expect(res.statusCode).toBe(503);
      expect(readdirSync(uploadsDir)).toEqual(['rozklad.txt']);
    });

    it('link: a failed index removal keeps the file', async () => {
      const linksDir = join(dir, 'links');
      mkdirSync(linksDir, { recursive: true });
      writeFileSync(join(linksDir, 'lnk-abc.json'), JSON.stringify(goodLink('lnk-abc')), 'utf8');
      app = await makeApp(indexer, dir);
      indexer.removeDocument.mockRejectedValueOnce(new Error('qdrant down'));
      const res = await app.inject({ method: 'DELETE', url: '/api/admin/links/lnk-abc', headers: { 'x-admin-token': TOKEN } });
      expect(res.statusCode).toBe(503);
      expect(readdirSync(linksDir)).toEqual(['lnk-abc.json']);
    });

    it('removes the index entry before the file', async () => {
      app = await makeApp(indexer, dir);
      const id = (await app.inject({ method: 'POST', url: '/api/admin/manual', headers: auth, payload: record })).json().id as string;
      const order: string[] = [];
      indexer.removeDocument.mockImplementationOnce(async () => {
        order.push(`index:${existsSync(join(dir, 'records', `${id}.json`)) ? 'file-present' : 'file-gone'}`);
        return 1;
      });
      const res = await app.inject({ method: 'DELETE', url: `/api/admin/manual/${id}`, headers: { 'x-admin-token': TOKEN } });
      expect(res.statusCode).toBe(200);
      expect(order).toEqual(['index:file-present']);
      expect(readdirSync(join(dir, 'records'))).toHaveLength(0);
    });
  });
});
