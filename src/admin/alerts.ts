import type { FastifyInstance, FastifyReply, RouteShorthandOptions } from 'fastify';
import { z } from 'zod';
import { AlertFileError, AlertLimitError, publicDestination, type AlertStore } from '../alerts/store.js';
import { TELEGRAM_UNAVAILABLE, type TelegramResult, type TelegramSender } from '../alerts/telegram.js';
import { ALERT_KINDS, ALERT_LABELS } from '../alerts/types.js';

/** What the alert admin routes need: the stored destinations, the sender, and the site name for the test text. */
export interface AlertsAdminDeps {
  store: AlertStore;
  send: TelegramSender;
  siteName: string;
}

const TOKEN_PATTERN = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
const CHAT_PATTERN = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;
const NAME_MESSAGE = 'Назва має бути від 1 до 60 символів.';
const TOKEN_MESSAGE = 'Токен бота має вигляд 123456:ABC… (його дає @BotFather).';
const CHAT_MESSAGE = 'ID чату — число (наприклад, -1001234567890) або @назва каналу.';
const KIND_MESSAGE = 'Невідомий тип сповіщень.';
const LIMIT_MESSAGE = 'Можна додати не більше 10 адресатів сповіщень. Видаліть зайвий.';
const FILE_MESSAGE = 'Файл налаштувань сповіщень (alerts.json у теці AUTH_DIR) пошкоджений. Виправте або видаліть його й перезапустіть сервер.';

const kindsSchema = z.array(z.enum(ALERT_KINDS, { error: KIND_MESSAGE }));

const createSchema = z.object({
  name: z.string().trim().min(1, NAME_MESSAGE).max(60, NAME_MESSAGE),
  token: z.string().trim().regex(TOKEN_PATTERN, TOKEN_MESSAGE),
  chatId: z.string().trim().regex(CHAT_PATTERN, CHAT_MESSAGE),
  enabled: z.boolean().optional(),
  kinds: kindsSchema,
});

/** An empty token keeps the stored one: the admin page sends no token when the field was left blank. */
const updateSchema = z.object({
  name: z.string().trim().min(1, NAME_MESSAGE).max(60, NAME_MESSAGE).optional(),
  token: z
    .string()
    .trim()
    .refine((value) => value === '' || TOKEN_PATTERN.test(value), { error: TOKEN_MESSAGE })
    .optional(),
  chatId: z.string().trim().regex(CHAT_PATTERN, CHAT_MESSAGE).optional(),
  enabled: z.boolean().optional(),
  kinds: kindsSchema.optional(),
});

/**
 * The Telegram alert settings under /api/admin/alerts. The same shared limit and access rule as the rest of
 * the admin surface (`opts`). A token is never returned: the list and every reply carry only its mask.
 */
export function registerAlertRoutes(app: FastifyInstance, deps: AlertsAdminDeps, opts: RouteShorthandOptions): void {
  const { store } = deps;

  app.get('/api/admin/alerts', opts, async () => ({
    kinds: ALERT_KINDS.map((kind) => ({ kind, label: ALERT_LABELS[kind] })),
    destinations: store.list().map(publicDestination),
    // Set when alerts.json could not be read at startup: the list is empty and every change is refused.
    fileError: store.loadError ? FILE_MESSAGE : null,
  }));

  // A store whose file is broken refuses every change before any lookup, so the admin sees why, not a 404.
  const brokenFile = (reply: FastifyReply) => reply.code(503).send({ error: 'alerts_file_broken', message: FILE_MESSAGE });

  app.post('/api/admin/alerts', opts, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'bad request' });
    }
    try {
      const destination = store.add(parsed.data);
      request.log.info({ event: 'admin_alert_add', id: destination.id });
      return reply.code(201).send({ destination: publicDestination(destination) });
    } catch (e) {
      if (e instanceof AlertLimitError) return reply.code(409).send({ error: 'limit_reached', message: LIMIT_MESSAGE });
      if (e instanceof AlertFileError) return reply.code(503).send({ error: 'alerts_file_broken', message: FILE_MESSAGE });
      throw e;
    }
  });

  app.put('/api/admin/alerts/:id', opts, async (request, reply) => {
    if (store.loadError) return brokenFile(reply);
    const id = (request.params as { id: string }).id;
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'bad request' });
    }
    let updated;
    try {
      updated = store.update(id, parsed.data);
    } catch (e) {
      if (e instanceof AlertFileError) return reply.code(503).send({ error: 'alerts_file_broken', message: FILE_MESSAGE });
      throw e;
    }
    if (!updated) return reply.code(404).send({ error: 'not_found', message: 'Адресата не знайдено.' });
    request.log.info({ event: 'admin_alert_update', id });
    return reply.send({ destination: publicDestination(updated) });
  });

  app.delete('/api/admin/alerts/:id', opts, async (request, reply) => {
    if (store.loadError) return brokenFile(reply);
    const id = (request.params as { id: string }).id;
    let removed;
    try {
      removed = store.remove(id);
    } catch (e) {
      if (e instanceof AlertFileError) return reply.code(503).send({ error: 'alerts_file_broken', message: FILE_MESSAGE });
      throw e;
    }
    if (!removed) return reply.code(404).send({ error: 'not_found', message: 'Адресата не знайдено.' });
    request.log.info({ event: 'admin_alert_remove', id });
    return reply.send({ ok: true });
  });

  app.post('/api/admin/alerts/:id/test', opts, async (request, reply) => {
    if (store.loadError) return brokenFile(reply);
    const id = (request.params as { id: string }).id;
    const destination = store.get(id);
    if (!destination) return reply.code(404).send({ error: 'not_found', message: 'Адресата не знайдено.' });
    const text = `Тестове сповіщення від асистента «${deps.siteName}». Якщо ви це бачите — усе налаштовано.`;
    let result: TelegramResult;
    try {
      result = await deps.send(destination.token, destination.chatId, text);
    } catch {
      result = { ok: false, error: TELEGRAM_UNAVAILABLE };
    }
    request.log.info({ event: 'admin_alert_test', id, ok: result.ok });
    if (!result.ok) return reply.code(502).send({ error: 'telegram_failed', message: result.error });
    return reply.send({ ok: true });
  });
}
