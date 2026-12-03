import type { LlmChainEvent, LlmChainStatus } from '../llm/events.js';
import type { AlertStore } from './store.js';
import { sendTelegram, type TelegramResult, type TelegramSender } from './telegram.js';
import { ALERT_LABELS, type Alert, type AlertDestination } from './types.js';

/** An alert plus the link it is about: the repeat limit of the llm_* kinds counts per link. */
export interface AlertNotice extends Alert {
  /** Link id ('local', 'gemini', …) for the llm_* kinds; 'all' when every link failed. */
  linkId?: string;
}

/** One llm_* alert per destination, kind and link in this window. */
const LLM_REPEAT_WINDOW_MS = 10 * 60_000;
/** question_new: at most this many per destination in the window. */
const QUESTION_WINDOW_MS = 60 * 60_000;
const QUESTION_MAX_PER_WINDOW = 30;
/** The question text in an alert is cut to this many characters. */
const QUESTION_MAX_CHARS = 300;
const ALERT_FAILED_ERROR = 'Помилка надсилання';

export interface AlertNotifierOptions {
  store: Pick<AlertStore, 'list'>;
  /** Replaces sendTelegram (tests). */
  send?: TelegramSender;
  /** The site name in the message header: "[site] Label". */
  siteName: string;
  /** Clock in milliseconds (tests). */
  now?: () => number;
  /** Receives `{ event: 'alert_failed', destination, error }` lines. Never receives a token. */
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Sends alerts to the subscribed Telegram destinations. `notify` is fire and forget: it never throws
 * and never waits for Telegram, so a chat answer is never held up by an alert.
 */
export class AlertNotifier {
  private readonly send: TelegramSender;
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;
  /** Last send time per "destination|kind|link". */
  private readonly lastLlmSend = new Map<string, number>();
  /** Send times per destination, for the question_new window. */
  private readonly questionSends = new Map<string, number[]>();

  constructor(private readonly options: AlertNotifierOptions) {
    this.send = options.send ?? sendTelegram;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  notify(alert: AlertNotice): void {
    try {
      const destinations = this.options.store.list().filter((d) => d.enabled && d.kinds.includes(alert.kind));
      if (destinations.length === 0) return;
      const text = `[${this.options.siteName}] ${ALERT_LABELS[alert.kind]}\n${alert.text}`;
      for (const destination of destinations) {
        if (!this.allowed(destination, alert)) continue;
        void this.deliver(destination, text);
      }
    } catch {
      // A broken alert path must never reach the chat that raised the event.
    }
  }

  /** Records the send when it is allowed, so a burst of one event counts once. */
  private allowed(destination: AlertDestination, alert: AlertNotice): boolean {
    const now = this.now();
    if (alert.kind === 'question_new') {
      const recent = (this.questionSends.get(destination.id) ?? []).filter((at) => now - at < QUESTION_WINDOW_MS);
      if (recent.length >= QUESTION_MAX_PER_WINDOW) {
        this.questionSends.set(destination.id, recent);
        return false;
      }
      recent.push(now);
      this.questionSends.set(destination.id, recent);
      return true;
    }
    if (alert.kind.startsWith('llm_')) {
      const key = `${destination.id}|${alert.kind}|${alert.linkId ?? ''}`;
      const last = this.lastLlmSend.get(key);
      if (last !== undefined && now - last < LLM_REPEAT_WINDOW_MS) return false;
      this.lastLlmSend.set(key, now);
      return true;
    }
    return true;
  }

  private async deliver(destination: AlertDestination, text: string): Promise<void> {
    let result: TelegramResult;
    try {
      result = await this.send(destination.token, destination.chatId, text);
    } catch {
      // A sender that throws may have put the URL (and so the token) into the error: only a generic text is kept.
      result = { ok: false, error: ALERT_FAILED_ERROR };
    }
    if (result.ok) return;
    try {
      this.log({ event: 'alert_failed', destination: destination.name, error: result.error });
    } catch {
      // A logger that throws must not turn into an unhandled rejection.
    }
  }
}

const cut = (text: string, max: number): string => Array.from(text).slice(0, max).join('');

/**
 * The alert for one chain event, or undefined when the event is not worth a message (a cloud answer
 * that worked). `status` lets the primary-failed text name the fallbacks that answer instead.
 */
export function alertFromChainEvent(event: LlmChainEvent, status?: LlmChainStatus): AlertNotice | undefined {
  switch (event.type) {
    case 'primary_failed': {
      let tail = '';
      if (status) {
        const fallbacks = status.links.filter((link) => link.id !== event.link.id).map((link) => link.name);
        tail = fallbacks.length > 0 ? `\nЗапит передано резервній моделі: ${fallbacks.join(', ')}.` : '\nРезервних моделей немає, відповіді не буде.';
      }
      return {
        kind: 'llm_primary_failed',
        linkId: event.link.id,
        text: `${event.link.name} (${event.link.model}) не відповіла.\nПричина: ${event.error}${tail}`,
      };
    }
    case 'primary_recovered':
      return {
        kind: 'llm_primary_recovered',
        linkId: event.link.id,
        text: `${event.link.name} (${event.link.model}) знову відповідає.`,
      };
    case 'fallback_failed':
      return {
        kind: 'llm_fallback_failed',
        linkId: event.link.id,
        text: `Резервна модель «${event.link.name}» (${event.link.model}${event.link.cloud ? ', хмара' : ''}) не відповіла.\nПричина: ${event.error}`,
      };
    case 'all_failed':
      return {
        kind: 'llm_all_failed',
        linkId: 'all',
        text: [
          'Жодна модель не відповіла, відвідувач отримав помилку.',
          ...event.errors.map((failure) => `• ${failure.link.name} (${failure.link.model}): ${failure.error}`),
        ].join('\n'),
      };
    case 'fallback_used':
      return undefined;
  }
}

/** The alert for a new question in the admin queue: the question in «», cut to 300 characters. */
export function alertFromQuestion(question: string): Alert {
  return { kind: 'question_new', text: `«${cut(question.trim(), QUESTION_MAX_CHARS)}»` };
}
