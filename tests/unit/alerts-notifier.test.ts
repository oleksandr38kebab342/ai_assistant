import { describe, expect, it } from 'vitest';
import { AlertNotifier, alertFromChainEvent, alertFromQuestion } from '../../src/alerts/notifier.js';
import type { AlertDestination } from '../../src/alerts/types.js';
import type { TelegramResult } from '../../src/alerts/telegram.js';
import type { LlmChainEvent, LlmChainStatus, LlmLinkInfo } from '../../src/llm/events.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const MINUTE = 60_000;
const LOCAL: LlmLinkInfo = { id: 'local', name: 'Локальна модель', model: 'qwen', cloud: false };
const GEMINI: LlmLinkInfo = { id: 'gemini', name: 'Gemini', model: 'gemini-3.8-flash', cloud: true };
const DEEPSEEK: LlmLinkInfo = { id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash', cloud: true };

function destination(id: string, overrides: Partial<AlertDestination> = {}): AlertDestination {
  return { id, name: `dest-${id}`, token: TOKEN, chatId: '42', enabled: true, kinds: ['question_new'], ...overrides };
}

/** A store that answers with the given destinations; the test may swap them. */
function storeOf(list: AlertDestination[]) {
  let current = list;
  return {
    list: () => current.map((d) => ({ ...d, kinds: [...d.kinds] })),
    set: (next: AlertDestination[]) => {
      current = next;
    },
  };
}

/** Lets the fire-and-forget deliveries finish. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Sent {
  token: string;
  chatId: string;
  text: string;
}

function recorder(result: TelegramResult = { ok: true }) {
  const sent: Sent[] = [];
  const send = async (token: string, chatId: string, text: string): Promise<TelegramResult> => {
    sent.push({ token, chatId, text });
    return result;
  };
  return { sent, send };
}

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe('AlertNotifier: subscriptions and text', () => {
  it('sends only to enabled destinations subscribed to the kind', async () => {
    const store = storeOf([
      destination('a', { kinds: ['question_new'] }),
      destination('b', { kinds: ['llm_all_failed'] }),
      destination('c', { kinds: ['question_new'], enabled: false }),
    ]);
    const rec = recorder();
    const notifier = new AlertNotifier({ store, send: rec.send, siteName: 'Site A' });
    notifier.notify({ kind: 'question_new', text: '«Чи є паркінг?»' });
    await flush();
    expect(rec.sent.map((s) => s.chatId)).toEqual(['42']);
    expect(rec.sent).toHaveLength(1);
  });

  it('sends the header "[site] label" and the text, to the destination’s own token and chat', async () => {
    const store = storeOf([destination('a', { kinds: ['question_new'], chatId: '-100500' })]);
    const rec = recorder();
    const notifier = new AlertNotifier({ store, send: rec.send, siteName: 'Гуртожиток' });
    notifier.notify({ kind: 'question_new', text: '«Чи є паркінг?»' });
    await flush();
    expect(rec.sent).toEqual([
      { token: TOKEN, chatId: '-100500', text: '[Гуртожиток] Нове питання без відповіді\n«Чи є паркінг?»' },
    ]);
  });

  it('sends nothing when no destination is subscribed', async () => {
    const rec = recorder();
    const notifier = new AlertNotifier({ store: storeOf([destination('a')]), send: rec.send, siteName: 'S' });
    notifier.notify({ kind: 'llm_all_failed', text: 'x', linkId: 'all' });
    await flush();
    expect(rec.sent).toEqual([]);
  });
});

describe('AlertNotifier: rate limits', () => {
  it('sends one llm_* alert per destination, kind and link in 10 minutes', async () => {
    const time = clock();
    const rec = recorder();
    const notifier = new AlertNotifier({ store: storeOf([destination('a', { kinds: ['llm_primary_failed'] })]), send: rec.send, siteName: 'S', now: time.now });
    const alert = { kind: 'llm_primary_failed' as const, text: 'x', linkId: 'local' };
    notifier.notify(alert);
    notifier.notify(alert);
    notifier.notify({ ...alert, linkId: 'other' });
    await flush();
    expect(rec.sent).toHaveLength(2);

    time.advance(10 * MINUTE - 1);
    notifier.notify(alert);
    await flush();
    expect(rec.sent).toHaveLength(2);

    time.advance(1);
    notifier.notify(alert);
    await flush();
    expect(rec.sent).toHaveLength(3);
  });

  it('keeps the llm_* limit separate per destination', async () => {
    const rec = recorder();
    const store = storeOf([destination('a', { kinds: ['llm_all_failed'] }), destination('b', { kinds: ['llm_all_failed'] })]);
    const notifier = new AlertNotifier({ store, send: rec.send, siteName: 'S', now: clock().now });
    notifier.notify({ kind: 'llm_all_failed', text: 'x', linkId: 'all' });
    await flush();
    expect(rec.sent).toHaveLength(2);
  });

  it('allows 30 question_new alerts per destination per hour, then holds until the hour passes', async () => {
    const time = clock();
    const rec = recorder();
    const notifier = new AlertNotifier({ store: storeOf([destination('a')]), send: rec.send, siteName: 'S', now: time.now });
    for (let i = 0; i < 31; i++) {
      notifier.notify({ kind: 'question_new', text: `q${i}` });
      time.advance(60_000 / 2);
    }
    await flush();
    expect(rec.sent).toHaveLength(30);
    expect(rec.sent.some((s) => s.text.includes('q30'))).toBe(false);

    // The first send was at t=0; once it is an hour old, one more is allowed.
    time.advance(60 * MINUTE);
    notifier.notify({ kind: 'question_new', text: 'later' });
    await flush();
    expect(rec.sent).toHaveLength(31);
  });
});

describe('AlertNotifier: never throws, never leaks the token', () => {
  it('does not throw when the store fails or the sender throws synchronously', async () => {
    const broken = { list: () => { throw new Error('disk gone'); } };
    expect(() => new AlertNotifier({ store: broken, siteName: 'S' }).notify({ kind: 'question_new', text: 'x' })).not.toThrow();

    const throwing = (() => {
      throw new Error(`sender broke with ${TOKEN}`);
    }) as unknown as (token: string, chatId: string, text: string) => Promise<TelegramResult>;
    const logs: Record<string, unknown>[] = [];
    const notifier = new AlertNotifier({ store: storeOf([destination('a')]), send: throwing, siteName: 'S', log: (e) => logs.push(e) });
    expect(() => notifier.notify({ kind: 'question_new', text: 'x' })).not.toThrow();
    await flush();
    expect(logs).toEqual([{ event: 'alert_failed', destination: 'dest-a', error: 'Помилка надсилання' }]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('a logger that throws does not break the notifier', async () => {
    const notifier = new AlertNotifier({
      store: storeOf([destination('a')]),
      send: async () => ({ ok: false, error: 'Bad Request: chat not found' }),
      siteName: 'S',
      log: () => {
        throw new Error('log down');
      },
    });
    expect(() => notifier.notify({ kind: 'question_new', text: 'x' })).not.toThrow();
    await flush();
  });

  it('logs a failed send as alert_failed with the destination name and the reason, never the token', async () => {
    const logs: Record<string, unknown>[] = [];
    const rec = recorder({ ok: false, error: 'Bad Request: chat not found' });
    const notifier = new AlertNotifier({ store: storeOf([destination('a')]), send: rec.send, siteName: 'S', log: (e) => logs.push(e) });
    notifier.notify({ kind: 'question_new', text: 'x' });
    await flush();
    expect(logs).toEqual([{ event: 'alert_failed', destination: 'dest-a', error: 'Bad Request: chat not found' }]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });
});

describe('alertFromChainEvent', () => {
  const status: LlmChainStatus = {
    links: [LOCAL, GEMINI, DEEPSEEK].map((link) => ({ ...link, state: 'ok' as const, lastError: null, lastErrorAt: null, lastSuccessAt: null })),
    lastAnsweredBy: null,
  };
  const at = '2026-12-02T10:00:00.000Z';

  it('primary_failed names the reason and the fallbacks that answer', () => {
    const alert = alertFromChainEvent({ type: 'primary_failed', link: LOCAL, error: 'connect ECONNREFUSED', at }, status);
    expect(alert).toMatchObject({ kind: 'llm_primary_failed', linkId: 'local' });
    expect(alert?.text).toContain('Причина: connect ECONNREFUSED');
    expect(alert?.text).toContain('Gemini, DeepSeek');
  });

  it('primary_failed without any fallback says that no answer will come', () => {
    const alone: LlmChainStatus = { links: [{ ...LOCAL, state: 'down', lastError: null, lastErrorAt: null, lastSuccessAt: null }], lastAnsweredBy: null };
    const alert = alertFromChainEvent({ type: 'primary_failed', link: LOCAL, error: 'timeout', at }, alone);
    expect(alert?.text).toContain('Резервних моделей немає');
  });

  it('fallback_failed gives the provider, the model and the reason', () => {
    const alert = alertFromChainEvent({ type: 'fallback_failed', link: GEMINI, error: '429 quota', at });
    expect(alert).toMatchObject({ kind: 'llm_fallback_failed', linkId: 'gemini' });
    expect(alert?.text).toContain('Gemini');
    expect(alert?.text).toContain('gemini-3.8-flash');
    expect(alert?.text).toContain('429 quota');
  });

  it('all_failed lists every link with its reason', () => {
    const alert = alertFromChainEvent({
      type: 'all_failed',
      errors: [
        { link: LOCAL, error: 'timeout' },
        { link: GEMINI, error: 'quota' },
      ],
      at,
    });
    expect(alert).toMatchObject({ kind: 'llm_all_failed', linkId: 'all' });
    expect(alert?.text).toContain('Локальна модель (qwen): timeout');
    expect(alert?.text).toContain('Gemini (gemini-3.8-flash): quota');
  });

  it('primary_recovered and a cloud answer that worked', () => {
    expect(alertFromChainEvent({ type: 'primary_recovered', link: LOCAL, at })).toMatchObject({ kind: 'llm_primary_recovered', linkId: 'local' });
    expect(alertFromChainEvent({ type: 'fallback_used', link: GEMINI, at })).toBeUndefined();
  });
});

describe('alertFromQuestion', () => {
  it('puts the question in «» and cuts it to 300 characters', () => {
    expect(alertFromQuestion('Чи є паркінг?')).toEqual({ kind: 'question_new', text: '«Чи є паркінг?»' });
    const long = alertFromQuestion('я'.repeat(500));
    expect(long.text).toBe(`«${'я'.repeat(300)}»`);
  });
});
