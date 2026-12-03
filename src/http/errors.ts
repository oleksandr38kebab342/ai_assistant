import { ZodError } from 'zod';
import { LlmError } from '../llm/errors.js';
import { DEFAULT_LANGUAGE, format, getLocale, type LocaleBundle } from '../locale/index.js';

interface ApiError {
  status: number;
  body: { error: string; message: string };
}

/**
 * Maps internal errors to HTTP responses with messages safe to show to site visitors. The messages
 * come from the bundle of `language` (the site language); the codes and statuses never change.
 */
export function toApiError(e: unknown, language = DEFAULT_LANGUAGE): ApiError {
  const errors = getLocale(language).errors;
  if (e instanceof ZodError) {
    return { status: 400, body: { error: 'invalid_request', message: validationMessage(e, errors) } };
  }
  if (e instanceof LlmError) {
    if (e.kind === 'busy') {
      return {
        status: 503,
        body: { error: 'llm_busy', message: errors.llm_busy },
      };
    }
    if (e.kind === 'aborted') {
      // The visitor closed the connection. Answering 5xx would log it as a server fault (app.ts).
      return { status: 499, body: { error: 'client_closed', message: errors.client_closed } };
    }
    if (e.kind === 'timeout') {
      return { status: 504, body: { error: 'llm_timeout', message: errors.llm_timeout } };
    }
    return { status: 503, body: { error: 'llm_unavailable', message: errors.llm_unavailable } };
  }
  const message = (e as Error)?.message ?? '';
  if (/qdrant|ECONNREFUSED|fetch failed|timeout/i.test(message)) {
    return { status: 503, body: { error: 'search_unavailable', message: errors.search_unavailable } };
  }
  return { status: 500, body: { error: 'internal_error', message: errors.internal_error } };
}

/** The text field of a request: the visitor's question in chat, the query in admin search. */
const TEXT_FIELDS = new Set(['message', 'query']);

/**
 * One sentence a visitor can act on, in the bundle's language. The schema's own wording ("message:
 * message is empty") is for developers; it stays in the code, and the response carries this instead.
 */
function validationMessage(e: ZodError, errors: LocaleBundle['errors']): string {
  const texts = e.issues.map((issue) => {
    const field = String(issue.path[0] ?? '');
    if (TEXT_FIELDS.has(field) && issue.code === 'too_small') return errors.message_empty;
    if (TEXT_FIELDS.has(field) && issue.code === 'too_big') {
      return format(errors.message_too_long, { max: Number((issue as { maximum?: number | bigint }).maximum ?? 0) });
    }
    if (field === 'conversation_id') return errors.invalid_conversation;
    return errors.invalid_request;
  });
  return [...new Set(texts)].join(' ');
}
