/**
 * Telegram alerts: the event kinds an admin can subscribe a destination to, and the stored
 * settings. Settings live in AUTH_DIR/alerts.json (src/alerts/store.ts); bot tokens are secrets
 * and leave the server only masked (see `maskToken`).
 */

/** Every alert kind, in the order the admin page lists them. */
export const ALERT_KINDS = [
  /** The local model failed and a cloud fallback took over. */
  'llm_primary_failed',
  /** The local model answers again. */
  'llm_primary_recovered',
  /** One cloud fallback failed. */
  'llm_fallback_failed',
  /** Every model failed: visitors get an error. */
  'llm_all_failed',
  /** A new question without an answer reached the admin queue (first time asked, not a repeat). */
  'question_new',
] as const;

export type AlertKind = (typeof ALERT_KINDS)[number];

/** Ukrainian labels for the admin page and the message header. */
export const ALERT_LABELS: Record<AlertKind, string> = {
  llm_primary_failed: 'Локальна модель не відповіла, працює резервна',
  llm_primary_recovered: 'Локальна модель знову працює',
  llm_fallback_failed: 'Резервна модель не відповіла',
  llm_all_failed: 'Жодна модель не відповіла',
  question_new: 'Нове питання без відповіді',
};

/** One Telegram destination: a bot token and a chat it writes to, with the alerts it wants. */
export interface AlertDestination {
  /** Random id, assigned by the server. */
  id: string;
  /** Admin's own label, e.g. "Олександр" or "Чат команди". */
  name: string;
  /** Bot token from @BotFather. Secret: never returned by the API or logged. */
  token: string;
  /** Telegram chat id: a user id, a group id (negative) or "@channelname". */
  chatId: string;
  enabled: boolean;
  kinds: AlertKind[];
}

export interface AlertSettings {
  destinations: AlertDestination[];
}

/** A destination as the admin API returns it: the token is masked. */
export type PublicAlertDestination = Omit<AlertDestination, 'token'> & { tokenMasked: string };

/** "123456:ABC…xyz9" -> "…xyz9"; a short or empty token -> "…". Never more than the last 4 characters. */
export function maskToken(token: string): string {
  return token.length > 8 ? `…${token.slice(-4)}` : '…';
}

/** One alert to send: its kind and the message text (plain text, Ukrainian). */
export interface Alert {
  kind: AlertKind;
  text: string;
}
