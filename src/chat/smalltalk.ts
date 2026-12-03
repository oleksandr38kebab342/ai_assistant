import { availableLocales, getLocale, type LocaleBundle } from '../locale/index.js';

type SmalltalkFragments = LocaleBundle['smalltalk'];

/**
 * Every language's small-talk fragments, as one alternation. Greetings, thanks and reactions are
 * recognised whatever the site language is: "Thanks", "Danke" and "Дякую" are small talk on any site.
 * Each fragment is a regex source compiled with the flags "iu" (see locale/*.json).
 */
function alternationOf(pick: (fragments: SmalltalkFragments) => string[]): string {
  return availableLocales()
    .flatMap((code) => pick(getLocale(code).smalltalk))
    .map((fragment) => `(?:${fragment})`)
    .join('|');
}

const SMALL_TALK_UNIT = `(?:${[
  alternationOf((s) => s.greetings),
  alternationOf((s) => s.reactions),
  alternationOf((s) => s.chitchat),
].join('|')})`;
/**
 * A message is small talk only when it consists of nothing but such units, optionally with
 * punctuation: "Ок, дякую!" is small talk, "Так, а де деканат?" is a question.
 */
const SMALL_TALK = new RegExp(`^${SMALL_TALK_UNIT}(?:\\s+${SMALL_TALK_UNIT})*$`, 'iu');

/**
 * Greetings, thanks and emotional reactions are not questions about the site. Searching the
 * knowledge base for them only produces irrelevant context that the model then tries to use.
 */
export function isSmallTalk(message: string): boolean {
  const text = message
    .trim()
    .toLowerCase()
    .replace(/[!?.,…;:\-–—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return true;
  if (text.split(' ').length > 6) return false;
  return SMALL_TALK.test(text);
}
