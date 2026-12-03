import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { AdminConfig, StorageConfig } from '../config/resolve.js';
import type { HtmlConfig } from '../config/knowledge.js';
import { fetchExternal, OutboundError, type ExternalResponse } from '../http/outbound.js';
import type { KnowledgeIndexer } from '../knowledge/indexer.js';
import { decodeHtml } from '../knowledge/charset.js';
import { CONTRACT_VERSION, describeContractDrift } from '../knowledge/index-contract.js';
import type { ReindexScheduler } from '../knowledge/webhook.js';
import type { LlmClient } from '../llm/types.js';
import type { LlmChain, LlmChainStatus } from '../llm/events.js';
import type { KnowledgeRepository } from '../qdrant/repository.js';
import {
  isExpired,
  linkDocumentId,
  manualFileToDocument,
  manualLinkToDocument,
  manualRecordToDocument,
  recordDocumentId,
  uploadDocumentId,
  SUPPORTED_UPLOAD,
  type ManualLink,
  type ManualRecord,
} from '../knowledge/manual.js';
import { parseHtml } from '../knowledge/parser.js';
import { QuestionStore } from '../chat/unanswered.js';
import { QuarantineStore } from '../security/quarantine.js';
import { authorize, sendDenied, type AccessPolicy } from '../auth/policy.js';
import { DEFAULT_LANGUAGE } from '../locale/index.js';
import { registerAlertRoutes, type AlertsAdminDeps } from './alerts.js';

export interface AdminDeps {
  /** Token gate and upload limit (ADMIN_*). */
  config: AdminConfig;
  /** Where manual records, uploads and the review queue live. */
  storage: Pick<StorageConfig, 'manualDir' | 'quarantineDir'>;
  /** The one access rule (src/auth/policy.ts): password sessions, the break-glass token, the Origin check. */
  policy: AccessPolicy;
  /** Shared per-client limit for the whole admin surface; runs before the access rule. */
  limit: preHandlerHookHandler;
  /** Per-route limit of GET /api/admin/status, the one admin route with no access rule. */
  statusRateLimit: { max: number; timeWindow: string };
  /** Queue of unanswered questions; shared with the chat service. */
  questions?: QuestionStore;
  indexer: KnowledgeIndexer;
  /** PDF page limit and OCR options for uploaded files. */
  pdf: { maxPages: number; ocr?: import('../knowledge/ocr.js').OcrOptions };
  /** HTML cleaning config, used to extract text from an added external link. */
  html: HtmlConfig;
  /** Language of the manual records, uploads and links: the site language. Default: DEFAULT_LANGUAGE. */
  language?: string;
  /** Telegram alert settings (/api/admin/alerts). Omit to leave those routes out. */
  alerts?: AlertsAdminDeps;
  /** Read-only sources for GET /api/admin/overview; each one missing becomes null in the reply. */
  overview?: {
    site?: { id: string; name: string; locale: string; logo?: string };
    llm?: Pick<LlmClient, 'model' | 'health' | 'load'>;
    /** The fallback chain (src/llm/fallback.ts): its links and their state. */
    chain?: Pick<LlmChain, 'status'>;
    repository?: Pick<KnowledgeRepository, 'collection' | 'countPoints' | 'contractCounts' | 'documentStates'>;
    /** Present only when the CMS webhook route is registered. */
    webhook?: Pick<ReindexScheduler, 'status'>;
    /** Path of the file whose presence means the setup wizard is closed. */
    setupClosedFile?: string;
  };
}

const LINK_TOTAL_TIMEOUT_MS = 30_000;
const LINK_MAX_BYTES = 5 * 1024 * 1024;
const LINK_MIN_CHARS = 120;
const LINK_BAD_URL = 'Вкажіть коректне зовнішнє http(s)-посилання.';

/**
 * The reply for a link that could not be fetched. A refused or malformed address on the URL the admin
 * typed is bad input (400); the same on a redirect hop is a bad redirect (422).
 */
function linkFetchError(e: OutboundError, requested: string): { status: number; error: string; message: string } {
  if ((e.code === 'invalid_url' || e.code === 'blocked_address') && e.url === requested) {
    return { status: 400, error: 'invalid_request', message: LINK_BAD_URL };
  }
  switch (e.code) {
    case 'invalid_url':
    case 'blocked_address':
      return { status: 422, error: 'bad_redirect', message: 'Посилання переадресовує на недопустиму адресу.' };
    case 'too_many_redirects':
      return { status: 422, error: 'too_many_redirects', message: 'Забагато переадресацій.' };
    case 'too_large':
      return { status: 413, error: 'too_large', message: 'Сторінка завелика.' };
    case 'unexpected_type':
      return { status: 422, error: 'not_html', message: 'За посиланням не HTML-сторінка. Для файлів скористайтесь завантаженням.' };
    case 'timeout':
      return { status: 422, error: 'fetch_timeout', message: 'Сторінка завантажується занадто довго.' };
    default:
      return { status: 422, error: 'fetch_failed', message: 'Не вдалося завантажити сторінку (недоступна або повільна).' };
  }
}

const recordSchema = z.object({
  title: z.string().trim().min(2).max(200),
  questions: z.array(z.string().trim().min(2)).min(1).max(20),
  answer: z.string().trim().min(2).max(4000),
  source_label: z.string().trim().max(200).optional(),
  valid_from: z.string().trim().max(40).optional(),
  valid_until: z.string().trim().max(40).optional(),
});

const stamp = (): string => {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

const safeName = (name: string): string =>
  name
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'file';

type StoredRecord<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Reads one stored JSON record. A broken file does not fail the listing: it comes back as
 * `{ ok: false }`, and the listing shows it, so the operator can see it and delete it.
 */
async function readStoredJson<T extends object>(file: string, log: FastifyRequest['log']): Promise<StoredRecord<T>> {
  let reason: string;
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null) return { ok: true, value: parsed as T };
    reason = 'not a JSON object';
  } catch (e) {
    reason = (e as Error).message;
  }
  log.warn({ event: 'admin_stored_file_unreadable', file, err: reason });
  return { ok: false, reason };
}

/** Listing entry for a file that cannot be read: its name is the title, so it can be deleted by id. */
const unreadable = (file: string, reason: string) => ({
  id: file.replace(/\.json$/, ''),
  title: `${file} — не читається`,
  unreadable: true as const,
  reason,
});

/** The uploads the admin lists and the overview counts: the supported extensions only. */
const isUploadFile = (name: string): boolean => SUPPORTED_UPLOAD.has(extname(name).toLowerCase());
const isJsonFile = (name: string): boolean => name.endsWith('.json');

/** How many entries of a directory pass the filter. A missing directory holds none. */
async function countFiles(dir: string, accept: (name: string) => boolean): Promise<number> {
  if (!existsSync(dir)) return 0;
  return (await readdir(dir)).filter(accept).length;
}

/** One overview source: its failure becomes null, so one broken source never fails the whole reply. */
async function settle<T>(source: () => T): Promise<Awaited<T> | null> {
  try {
    return await source();
  } catch {
    return null;
  }
}

/** The documents count scrolls the whole index, so its in-flight promise is shared for this long. */
const OVERVIEW_DOCUMENTS_CACHE_MS = 30_000;

export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { config, storage, indexer, policy } = deps;
  const language = deps.language ?? DEFAULT_LANGUAGE;
  const root = resolve(storage.manualDir);
  const recordsDir = join(root, 'records');
  const uploadsDir = join(root, 'uploads');
  const quarantine = new QuarantineStore(storage.quarantineDir);

  // Every admin route runs the shared limit first (one counter for the whole surface, built in app.ts),
  // then the one access rule. Reads are open to any signed-in role; every other method is a write.
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    const access = request.method === 'GET' || request.method === 'HEAD' ? 'read' : 'write';
    const decision = authorize(request, policy, access);
    if (!decision.ok) return sendDenied(reply, decision);
  };
  const opts = { preHandler: [deps.limit, guard] };
  if (deps.alerts) registerAlertRoutes(app, deps.alerts, opts);

  // --- Q&A records ---

  app.post('/api/admin/manual', opts, async (request, reply) => {
    const parsed = recordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'bad record' });
    }
    if (isExpired(parsed.data.valid_until)) {
      return reply.code(400).send({ error: 'invalid_request', message: 'Дата «актуально до» вже минула — запис не додано.' });
    }
    const id = `rec-${stamp()}-${randomBytes(2).toString('hex')}`;
    const rec: ManualRecord = { id, created_at: new Date().toISOString(), ...parsed.data };
    await mkdir(recordsDir, { recursive: true });
    const file = join(recordsDir, `${id}.json`);
    await writeFile(file, JSON.stringify(rec, null, 2), 'utf8');
    try {
      await indexer.indexOne(manualRecordToDocument(rec, language));
    } catch (e) {
      // Keep the file and the index consistent: if indexing failed, the record does not exist.
      await rm(file).catch(() => {});
      request.log.error({ event: 'admin_manual_index_error', id, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося проіндексувати запис. Спробуйте ще раз.' });
    }
    request.log.info({ event: 'admin_manual_add', id });
    return reply.code(201).send({ id });
  });

  app.get('/api/admin/manual', opts, async (request) => {
    if (!existsSync(recordsDir)) return { records: [] };
    const files = (await readdir(recordsDir)).filter((f) => f.endsWith('.json')).sort().reverse();
    const loaded = await Promise.all(files.map((f) => readStoredJson<ManualRecord>(join(recordsDir, f), request.log)));
    const records = loaded.map((result, i) => (result.ok ? result.value : { ...unreadable(files[i]!, result.reason), questions: [] }));
    return { records };
  });

  app.delete('/api/admin/manual/:id', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (!/^rec-[\w-]+$/.test(id)) return reply.code(400).send({ error: 'invalid_request', message: 'bad id' });
    const file = join(recordsDir, `${id}.json`);
    if (!existsSync(file)) return reply.code(404).send({ error: 'not_found', message: 'Запис не знайдено.' });
    // Index first: if that fails the file stays, so the record is still listed and the delete can be retried.
    try {
      await indexer.removeDocument(recordDocumentId(id));
    } catch (e) {
      request.log.error({ event: 'admin_manual_remove_error', id, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося видалити запис з індексу. Спробуйте ще раз.' });
    }
    await rm(file);
    request.log.info({ event: 'admin_manual_remove', id });
    return reply.send({ ok: true });
  });

  // --- Uploaded files ---

  app.post('/api/admin/upload', opts, async (request, reply) => {
    // request.file() throws when the request is not multipart; treat that as a bad request.
    let file: Awaited<ReturnType<FastifyRequest['file']>>;
    try {
      // The size cap is checked below, on the stream, so the 413 answer is ours. With the plugin's own
      // throw, toBuffer() rejects first with a generic error and the too_large branch never runs.
      file = await request.file({ throwFileSizeLimit: false });
    } catch {
      return reply.code(400).send({ error: 'invalid_request', message: 'Очікується форма із файлом.' });
    }
    if (!file) return reply.code(400).send({ error: 'invalid_request', message: 'Файл не надіслано.' });
    const ext = extname(file.filename).toLowerCase();
    if (!SUPPORTED_UPLOAD.has(ext)) {
      return reply.code(400).send({ error: 'invalid_request', message: `Формат ${ext || '—'} не підтримується. Можна: PDF, Word (.docx), TXT, MD.` });
    }
    // Read the stream with a running total. Bytes past the cap are dropped rather than buffered, so memory
    // never holds more than the cap, and the 413 is decided before the file is saved or parsed.
    const maxBytes = config.maxUploadMb * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.file) {
      size += chunk.byteLength;
      if (size <= maxBytes) chunks.push(chunk);
    }
    if (file.file.truncated || size > maxBytes) {
      return reply.code(413).send({ error: 'too_large', message: `Файл більший за ${config.maxUploadMb} МБ.` });
    }
    const data = new Uint8Array(Buffer.concat(chunks));
    await mkdir(uploadsDir, { recursive: true });
    const name = `${stamp()}_${safeName(file.filename)}`;
    const saved = join(uploadsDir, name);
    await writeFile(saved, data);
    try {
      const doc = await manualFileToDocument(name, data, { ...deps.pdf, language });
      if (doc.content.length < 40) {
        await rm(saved).catch(() => {});
        return reply.code(422).send({ error: 'empty', message: 'З файлу не вдалося витягти текст (можливо, це скан без тексту).' });
      }
      await indexer.indexOne(doc);
      request.log.info({ event: 'admin_upload_add', file: name, chars: doc.content.length });
      return reply.code(201).send({ file: name, chars: doc.content.length });
    } catch (e) {
      // A broken file (e.g. a .docx that is not a real zip) or an indexing error: nothing is kept.
      await rm(saved).catch(() => {});
      request.log.error({ event: 'admin_upload_error', file: name, err: (e as Error).message });
      return reply.code(422).send({ error: 'parse_failed', message: 'Не вдалося обробити файл. Перевірте, що це коректний PDF, DOCX, TXT або MD.' });
    }
  });

  app.get('/api/admin/uploads', opts, async () => {
    if (!existsSync(uploadsDir)) return { files: [] };
    const files = (await readdir(uploadsDir)).filter(isUploadFile);
    return { files: files.sort().reverse() };
  });

  app.delete('/api/admin/uploads/:name', opts, async (request, reply) => {
    const name = (request.params as { name: string }).name;
    const file = resolve(join(uploadsDir, name));
    if (!file.startsWith(uploadsDir + sep)) return reply.code(400).send({ error: 'invalid_request', message: 'bad name' });
    if (!existsSync(file)) return reply.code(404).send({ error: 'not_found', message: 'Файл не знайдено.' });
    try {
      await indexer.removeDocument(uploadDocumentId(name));
    } catch (e) {
      request.log.error({ event: 'admin_upload_remove_error', file: name, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося видалити файл з індексу. Спробуйте ще раз.' });
    }
    await rm(file);
    request.log.info({ event: 'admin_upload_remove', file: name });
    return reply.send({ ok: true });
  });

  // --- Important external links (fetched once and snapshotted) ---

  const linksDir = join(root, 'links');

  app.post('/api/admin/link', opts, async (request, reply) => {
    const raw = (request.body as { url?: string } | undefined)?.url?.trim();
    let href: string | undefined;
    try {
      href = raw ? new URL(raw).href : undefined;
    } catch {
      href = undefined;
    }
    if (!href) return reply.code(400).send({ error: 'invalid_request', message: LINK_BAD_URL });

    // One outbound path (http/outbound.ts): DNS-checked addresses, every redirect hop checked, the body capped.
    let res: ExternalResponse;
    try {
      res = await fetchExternal(href, {
        timeoutMs: LINK_TOTAL_TIMEOUT_MS,
        maxBytes: LINK_MAX_BYTES,
        maxRedirects: 3,
        accept: /text\/html|xml/i,
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
    } catch (e) {
      if (!(e instanceof OutboundError)) throw e;
      request.log.warn({ event: 'admin_link_fetch_error', url: href, code: e.code, err: e.message });
      const failure = linkFetchError(e, href);
      return reply.code(failure.status).send({ error: failure.error, message: failure.message });
    }
    if (!res.ok) return reply.code(422).send({ error: 'fetch_failed', message: `Сторінка відповіла ${res.status}.` });
    const html = decodeHtml(res.body, res.headers.get('content-type'));

    const parsed = parseHtml(html, deps.html);
    if (parsed.content.length < LINK_MIN_CHARS) {
      return reply
        .code(422)
        .send({ error: 'too_little_text', message: 'На сторінці майже немає тексту — ймовірно, він підвантажується скриптом. Внесіть дані вручну як відповідь.' });
    }
    const id = `lnk-${stamp()}-${randomBytes(2).toString('hex')}`;
    const rec: ManualLink = { id, url: href, title: parsed.title || href, content: parsed.content, added_at: new Date().toISOString() };
    await mkdir(linksDir, { recursive: true });
    const file = join(linksDir, `${id}.json`);
    await writeFile(file, JSON.stringify(rec, null, 2), 'utf8');
    try {
      await indexer.indexOne(manualLinkToDocument(rec, language));
    } catch (e) {
      await rm(file).catch(() => {});
      request.log.error({ event: 'admin_link_index_error', id, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося проіндексувати сторінку. Спробуйте ще раз.' });
    }
    request.log.info({ event: 'admin_link_add', id, url: href, chars: parsed.content.length });
    return reply.code(201).send({ id, title: rec.title, chars: parsed.content.length });
  });

  app.get('/api/admin/links', opts, async (request) => {
    if (!existsSync(linksDir)) return { links: [] };
    const files = (await readdir(linksDir)).filter((f) => f.endsWith('.json')).sort().reverse();
    const loaded = await Promise.all(files.map((f) => readStoredJson<ManualLink>(join(linksDir, f), request.log)));
    const links = loaded.map((result, i) =>
      result.ok
        ? { id: result.value.id, url: result.value.url, title: result.value.title, added_at: result.value.added_at }
        : { ...unreadable(files[i]!, result.reason), url: '', added_at: '' },
    );
    return { links };
  });

  app.delete('/api/admin/links/:id', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (!/^lnk-[\w-]+$/.test(id)) return reply.code(400).send({ error: 'invalid_request', message: 'bad id' });
    const file = join(linksDir, `${id}.json`);
    if (!existsSync(file)) return reply.code(404).send({ error: 'not_found', message: 'Посилання не знайдено.' });
    try {
      await indexer.removeDocument(linkDocumentId(id));
    } catch (e) {
      request.log.error({ event: 'admin_link_remove_error', id, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося видалити посилання з індексу. Спробуйте ще раз.' });
    }
    await rm(file);
    request.log.info({ event: 'admin_link_remove', id });
    return reply.send({ ok: true });
  });

  // --- Unanswered questions ---
  const questions = deps.questions ?? new QuestionStore(join(root, 'questions'));

  app.get('/api/admin/questions', opts, async () => ({ questions: questions.list() }));

  app.post('/api/admin/questions/:id/answer', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const parsed = z
      .object({
        answer: z.string().trim().min(2).max(4000),
        title: z.string().trim().min(2).max(200).optional(),
        /** Where the answer comes from: page title, PDF name, table, or "адміністратор". */
        source: z.string().trim().min(2).max(200).optional(),
        /** Similar questions answered by the same text; the UI groups them. */
        question_ids: z.array(z.string().regex(/^q-[a-f0-9]{16}$/)).max(50).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'bad answer' });
    }
    const ids = [...new Set([id, ...(parsed.data.question_ids ?? [])])];
    const pendingList = ids.map((questionId) => questions.get(questionId)).filter((q) => q !== undefined);
    if (!pendingList.length) return reply.code(404).send({ error: 'not_found', message: 'Питання вже оброблене.' });
    const primary = pendingList[0]!;
    const recordId = `rec-${stamp()}-${randomBytes(2).toString('hex')}`;
    const rec: ManualRecord = {
      id: recordId,
      created_at: new Date().toISOString(),
      title: parsed.data.title ?? primary.question.slice(0, 80),
      questions: pendingList.map((question) => question.question),
      answer: parsed.data.answer,
      source_label: parsed.data.source ?? 'Відповідь адміністратора',
    };
    await mkdir(recordsDir, { recursive: true });
    const file = join(recordsDir, `${recordId}.json`);
    await writeFile(file, JSON.stringify(rec, null, 2), 'utf8');
    try {
      await indexer.indexOne(manualRecordToDocument(rec, language));
    } catch (e) {
      await rm(file).catch(() => {});
      request.log.error({ event: 'admin_question_index_error', id: recordId, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося проіндексувати відповідь. Спробуйте ще раз.' });
    }
    for (const question of pendingList) questions.remove(question.id);
    request.log.info({ event: 'admin_question_answered', question_ids: pendingList.map((q) => q.id), record_id: recordId });
    return reply.code(201).send({ id: recordId, questions: pendingList.length });
  });

  app.delete('/api/admin/questions/:id', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (!questions.remove(id)) return reply.code(404).send({ error: 'not_found', message: 'Питання не знайдено.' });
    request.log.info({ event: 'admin_question_dismissed', id });
    return reply.send({ ok: true });
  });

  // --- Quarantine: documents stopped by the ingestion security scanner ---

  app.get('/api/admin/quarantine', opts, async () => ({ items: quarantine.list() }));

  app.post('/api/admin/quarantine/:id/approve', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const item = quarantine.get(id);
    if (!item) return reply.code(404).send({ error: 'not_found', message: 'Документ не знайдено.' });
    // The approval is recorded before indexing, so every later update keeps the document. If indexing
    // fails it is withdrawn again: the decision must not take effect while the document is not indexed.
    quarantine.approve(item.document);
    try {
      await indexer.indexOne(item.document);
    } catch (e) {
      quarantine.revoke(item.document.document_id);
      request.log.error({ event: 'admin_quarantine_index_error', id, err: (e as Error).message });
      return reply.code(503).send({ error: 'index_failed', message: 'Не вдалося проіндексувати документ. Спробуйте ще раз.' });
    }
    quarantine.remove(id);
    request.log.info({ event: 'admin_quarantine_approved', id, source: item.source });
    return reply.code(201).send({ ok: true, document_id: item.document.document_id });
  });

  app.delete('/api/admin/quarantine/:id', opts, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (!quarantine.remove(id)) return reply.code(404).send({ error: 'not_found', message: 'Документ не знайдено.' });
    request.log.info({ event: 'admin_quarantine_rejected', id });
    return reply.send({ ok: true });
  });

  // Whether the panel is usable at all (for the page to show a helpful message).
  app.get('/api/admin/status', { config: { rateLimit: deps.statusRateLimit } }, async () => ({
    // The same condition as the policy's 503: a token counts only when ALLOW_ADMIN_TOKEN is on.
    enabled: Boolean(policy.auth || (policy.allowToken && policy.token)),
    auth: Boolean(policy.auth),
  }));

  // --- Overview: one read for the admin home. Every source is optional; a failing one is null, never a 500 ---

  const overview = deps.overview ?? {};
  let documentsCache: { at: number; count: Promise<number> } | undefined;
  // A failed count is dropped, so the next request asks again instead of replaying the failure.
  const countDocuments = (repository: Pick<KnowledgeRepository, 'documentStates'>): Promise<number> => {
    if (documentsCache && Date.now() - documentsCache.at < OVERVIEW_DOCUMENTS_CACHE_MS) return documentsCache.count;
    const count = (async () => (await repository.documentStates()).size)();
    const entry = { at: Date.now(), count };
    documentsCache = entry;
    count.catch(() => {
      if (documentsCache === entry) documentsCache = undefined;
    });
    return count;
  };

  const indexStatus = async () => {
    const repository = overview.repository;
    if (!repository) return null;
    const [chunks, documents] = await Promise.all([
      settle(() => repository.countPoints(undefined, { exact: false })),
      settle(() => countDocuments(repository)),
    ]);
    return { collection: repository.collection, chunks, documents };
  };

  const contractStatus = async () => {
    const repository = overview.repository;
    const contract = deps.indexer.contract;
    if (!repository || typeof contract?.search !== 'string') return null;
    return settle(async () => {
      const counts = await repository.contractCounts(contract);
      const warnings = describeContractDrift(repository.collection, counts);
      return {
        version: CONTRACT_VERSION,
        search: contract.search,
        build: contract.build,
        total: counts.total,
        unstamped: counts.unstamped,
        other_search: counts.otherSearch,
        other_build: counts.otherBuild,
        drift: warnings.length > 0,
        warnings,
      };
    });
  };

  const llmStatus = async () => {
    const llm = overview.llm;
    if (!llm) return null;
    return settle(async () => {
      const health = await llm.health();
      const load = (llm.load ?? {}) as { active?: unknown; waiting?: unknown };
      return {
        model: llm.model,
        reachable: health.ok,
        model_available: health.modelAvailable,
        active: typeof load.active === 'number' ? load.active : null,
        waiting: typeof load.waiting === 'number' ? load.waiting : null,
      };
    });
  };

  // The chain's own status is a plain read; a failure is null, like every other overview source.
  const chainStatus = async (): Promise<LlmChainStatus | null> => {
    const chain = overview.chain;
    if (!chain) return null;
    return settle(() => chain.status());
  };

  const webhookStatus = async () => {
    const webhook = overview.webhook;
    if (!webhook) return null;
    return settle(() => {
      const status = webhook.status();
      return { state: status.state, pending: status.pending, last: status.last ?? null };
    });
  };

  const setupStatus = async () => {
    const closedFile = overview.setupClosedFile;
    if (!closedFile) return null;
    return settle(async () => {
      const closed = existsSync(closedFile);
      let closedAt: string | null = null;
      if (closed) {
        try {
          const marker = JSON.parse(await readFile(closedFile, 'utf8')) as { closed_at?: unknown };
          if (typeof marker.closed_at === 'string') closedAt = marker.closed_at;
        } catch {
          // A marker that cannot be read still closes the wizard; it just has no time to show.
        }
      }
      return { closed, closed_at: closedAt };
    });
  };

  const countsStatus = async () => {
    const [questionCount, quarantineCount, records, links, uploads] = await Promise.all([
      settle(() => questions.list().length),
      settle(() => quarantine.list().length),
      settle(() => countFiles(recordsDir, isJsonFile)),
      settle(() => countFiles(linksDir, isJsonFile)),
      settle(() => countFiles(uploadsDir, isUploadFile)),
    ]);
    return { questions: questionCount, quarantine: quarantineCount, records, links, uploads };
  };

  app.get('/api/admin/overview', opts, async () => {
    const site = overview.site;
    const [index, contract, llm, llmChain, webhook, setup, counts] = await Promise.all([
      indexStatus(),
      contractStatus(),
      llmStatus(),
      chainStatus(),
      webhookStatus(),
      setupStatus(),
      countsStatus(),
    ]);
    return {
      generated_at: new Date().toISOString(),
      site: site ? { id: site.id, name: site.name, locale: site.locale, logo: site.logo ?? null } : null,
      index,
      contract,
      llm,
      llm_chain: llmChain,
      webhook,
      setup,
      counts,
    };
  });
}
