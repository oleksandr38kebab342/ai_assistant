import type { LlmClient } from '../llm/types.js';

/** A rewrite longer than this many times the question (plus slack) is the model rambling, not a query. */
const MAX_GROWTH = 3;
const SLACK_CHARS = 40;
/** Generation stops here even without a line break: a search query is one short line. */
const MAX_CHARS = 300;
const REWRITE_TOKENS = 64;
const RETRY_TEMPERATURE = 0.6;

/**
 * The search wording of a question in the site's language: translated when the visitor wrote in
 * another one, with spelling mistakes fixed. It is used for retrieval only; the model answers the
 * visitor's own words, so the reply stays in their language.
 */
function rewritePrompt(siteLanguage: string): string {
  return [
    `You turn a website visitor's message into a search query in ${siteLanguage}.`,
    `- Translate it into ${siteLanguage} if it is written in another language. Every word of the query must be ${siteLanguage}: translate words of related languages too, never keep them as they are.`,
    '- Fix spelling mistakes and typos.',
    '- Keep names, numbers, e-mail addresses and codes exactly as written.',
    '- Do not answer the question, do not add words, do not explain.',
    '- Output one line: the query only.',
  ].join('\n');
}

/** First line of the output, without quotes or a "Query:" label the model may add. */
function clean(output: string): string {
  const line = output.split(/\r?\n/).find((l) => l.trim()) ?? '';
  return line
    .replace(/^\s*(?:query|search query|запит)\s*:\s*/i, '')
    .replace(/^["'«“„]+|["'»”]+$/g, '')
    .trim();
}

/** "магіstersкі": a word the model half-translated, with Cyrillic and Latin letters inside it. */
const MIXED_SCRIPT_WORD = /(?=[\p{L}'’]*\p{Script=Cyrillic})(?=[\p{L}'’]*\p{Script=Latin})[\p{L}'’]+/u;

async function rewriteOnce(
  llm: Pick<LlmClient, 'events'>,
  question: string,
  siteLanguage: string,
  temperature: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let output = '';
  try {
    const messages = [
      { role: 'system' as const, content: rewritePrompt(siteLanguage) },
      { role: 'user' as const, content: question },
    ];
    for await (const event of llm.events(messages, { signal: stop.signal, temperature, numPredict: REWRITE_TOKENS })) {
      output += event.text;
      if (/\n\s*\S/.test(output) || output.length > MAX_CHARS || event.done) break;
    }
  } catch {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    return undefined;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stop.abort();
  }
  const query = clean(output);
  if (!query || query.length > question.length * MAX_GROWTH + SLACK_CHARS) return undefined;
  if (query.toLowerCase() === question.trim().toLowerCase()) return undefined;
  return query;
}

/**
 * Rewrites `question` for search, or returns undefined when the model fails, answers instead of
 * rewriting, or returns the question unchanged. A failure never blocks the turn: the caller then
 * searches with the visitor's own words. Deterministic first (temperature 0: the same question
 * searches the same way); a rewrite with a half-translated word gets one more try, and the first
 * one stands if that is no better.
 */
export async function rewriteForSearch(
  llm: Pick<LlmClient, 'events'>,
  question: string,
  siteLanguage: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const first = await rewriteOnce(llm, question, siteLanguage, 0, signal);
  if (!first || !MIXED_SCRIPT_WORD.test(first)) return first;
  const second = await rewriteOnce(llm, question, siteLanguage, RETRY_TEMPERATURE, signal);
  return second && !MIXED_SCRIPT_WORD.test(second) ? second : first;
}
