import { describe, expect, it } from 'vitest';
import { sendTelegram, TELEGRAM_TEXT_MAX, TELEGRAM_UNAVAILABLE } from '../../src/alerts/telegram.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const CHAT = '-1001234567890';

interface Captured {
  url: string;
  method: string | undefined;
  body: Record<string, unknown>;
}

/** A fetch that records the request and answers with the given status and JSON body. */
function fakeFetch(status: number, body: unknown, captured: Captured[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

describe('sendTelegram', () => {
  it('posts the message as JSON to sendMessage with the link preview off', async () => {
    const captured: Captured[] = [];
    const result = await sendTelegram(TOKEN, CHAT, 'Привіт', { fetch: fakeFetch(200, { ok: true, result: {} }, captured) });
    expect(result).toEqual({ ok: true });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(captured[0]!.method).toBe('POST');
    expect(captured[0]!.body).toEqual({ chat_id: CHAT, text: 'Привіт', disable_web_page_preview: true });
  });

  it('cuts the text to 4000 characters before it is sent', async () => {
    const captured: Captured[] = [];
    await sendTelegram(TOKEN, CHAT, 'a'.repeat(5000), { fetch: fakeFetch(200, { ok: true }, captured) });
    expect((captured[0]!.body.text as string).length).toBe(TELEGRAM_TEXT_MAX);
  });

  it('returns Telegram’s own reason when the answer is an error', async () => {
    const result = await sendTelegram(TOKEN, CHAT, 'x', {
      fetch: fakeFetch(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
    });
    expect(result).toEqual({ ok: false, error: 'Bad Request: chat not found' });
  });

  it('returns the generic text when an error answer has no description', async () => {
    const result = await sendTelegram(TOKEN, CHAT, 'x', { fetch: fakeFetch(502, 'Bad gateway html-ish') });
    expect(result).toEqual({ ok: false, error: TELEGRAM_UNAVAILABLE });
  });

  it('keeps the token out of a fetch error that carries the request URL', async () => {
    const failing = (async (input: string | URL | Request) => {
      throw new TypeError(`fetch failed for ${String(input)}`);
    }) as unknown as typeof fetch;
    const result = await sendTelegram(TOKEN, CHAT, 'x', { fetch: failing });
    expect(result).toEqual({ ok: false, error: TELEGRAM_UNAVAILABLE });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('api.telegram.org');
  });

  it('removes the token if Telegram ever puts it into its description', async () => {
    const result = await sendTelegram(TOKEN, CHAT, 'x', {
      fetch: fakeFetch(401, { ok: false, description: `Unauthorized: bot${TOKEN}` }),
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('gives up after timeoutMs with the generic text, and the token stays out of it', async () => {
    const hangs = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error(`aborted ${TOKEN}`)));
      })) as unknown as typeof fetch;
    const result = await sendTelegram(TOKEN, CHAT, 'x', { fetch: hangs, timeoutMs: 20 });
    expect(result).toEqual({ ok: false, error: TELEGRAM_UNAVAILABLE });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('answers the generic text when the body is not JSON', async () => {
    const notJson = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    const result = await sendTelegram(TOKEN, CHAT, 'x', { fetch: notJson });
    expect(result).toEqual({ ok: false, error: TELEGRAM_UNAVAILABLE });
  });
});
