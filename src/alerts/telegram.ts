/**
 * Sends one message through the Telegram Bot API. The bot token is in the URL of every request, so
 * nothing here logs or rethrows a fetch error: a failure becomes a plain result, and the token is
 * scrubbed from any text Telegram returns.
 */

export type TelegramResult = { ok: true } | { ok: false; error: string };

/** The sender the notifier and the admin test route use: the token, the chat id and the text. */
export type TelegramSender = (token: string, chatId: string, text: string) => Promise<TelegramResult>;

export interface TelegramOptions {
  /** Replaces the global fetch (tests). */
  fetch?: typeof fetch;
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
}

/** Telegram's limit is 4096 characters; the text is cut below it with some room to spare. */
export const TELEGRAM_TEXT_MAX = 4000;
const DEFAULT_TIMEOUT_MS = 10_000;
/** Shown when the request failed without an answer from Telegram (network, timeout, refused). */
export const TELEGRAM_UNAVAILABLE = 'Telegram недоступний';
const DESCRIPTION_MAX = 300;

interface TelegramBody {
  ok?: unknown;
  description?: unknown;
}

export async function sendTelegram(
  token: string,
  chatId: string,
  text: string,
  options: TelegramOptions = {},
): Promise<TelegramResult> {
  const doFetch = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const res = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: Array.from(text).slice(0, TELEGRAM_TEXT_MAX).join(''),
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => undefined)) as TelegramBody | undefined;
    if (res.ok && body?.ok === true) return { ok: true };
    return { ok: false, error: telegramError(body, token) };
  } catch {
    // The fetch error may carry the request URL, which holds the token: its text is never kept.
    return { ok: false, error: TELEGRAM_UNAVAILABLE };
  } finally {
    clearTimeout(timer);
  }
}

/** Telegram's own reason ("Bad Request: chat not found"), with the token removed if it ever appears in it. */
function telegramError(body: TelegramBody | undefined, token: string): string {
  const description = typeof body?.description === 'string' ? body.description : '';
  if (!description.trim()) return TELEGRAM_UNAVAILABLE;
  const scrubbed = token ? description.split(token).join('…') : description;
  return Array.from(scrubbed).slice(0, DESCRIPTION_MAX).join('');
}
