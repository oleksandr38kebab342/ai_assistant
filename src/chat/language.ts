import { francAll } from 'franc';
import { availableLocales, DEFAULT_LANGUAGE, getLocale, hasLocale, primaryLanguage, type Script } from '../locale/index.js';


/**
 * Which languages the assistant may answer in. `default` is the site language; `languages` is the
 * closed set the detector can return. Anything outside `languages` never reaches the prompt.
 */
export interface LanguagePolicy {
  default: string;
  languages: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Latin-script languages that franc recognises in a longer message but that have no locale bundle:
 * the answer follows them, the system texts fall back to English. Cyrillic ones (bg, sr) are left
 * out on purpose: on short messages they compete with Ukrainian and win wrongly.
 */
const RECOGNISED_WITHOUT_BUNDLE = ['fr', 'it', 'es', 'pt', 'nl', 'cs', 'sk'];

/**
 * Languages the assistant never answers in, whatever the site config lists or the visitor writes.
 * A Russian message is answered in Ukrainian on a Cyrillic match (or in the site language), and a site
 * whose own language is Russian gets the default language instead.
 */
const NEVER_ANSWERED = new Set(['ru']);

function answerable(code: string): boolean {
  return !NEVER_ANSWERED.has(primaryLanguage(code));
}

/**
 * Policy for a site. The visitor is answered in the language they wrote in, whatever the site's own
 * language: every language with a bundle, the recognised ones above, and any the site lists. The site
 * language is the default, and the prior for a short or ambiguous message.
 */
export function languagePolicy(locale: string, extra: string[] = []): LanguagePolicy {
  const siteLanguage = primaryLanguage(locale);
  const defaultLanguage = answerable(siteLanguage) ? siteLanguage : DEFAULT_LANGUAGE;
  return {
    default: defaultLanguage,
    // Order breaks ties for a message without evidence: English first (an unknown Latin "Bonjour" on a
    // Cyrillic site), then Ukrainian.
    languages: unique([defaultLanguage, ...extra.map(primaryLanguage), 'en', 'uk', ...availableLocales(), ...RECOGNISED_WITHOUT_BUNDLE]).filter(
      answerable,
    ),
  };
}

/*
 * Detection policy. The site language is the prior: a short message is answered in it unless the
 * message gives evidence for another allowed language. Steps:
 *   1. Empty text -> the site language.
 *   2. The dominant script of the letters decides which allowed languages are possible at all
 *      (Cyrillic, Latin, Han, Kana, ...). Kana means Japanese even when Han characters are present.
 *   3. One possible language -> it. None -> the site language.
 *   4. Each possible language scores its evidence: +1 per token that is one of its frequent words,
 *      +2 per token that contains one of its letters. Texts with 20 or more letters also get a
 *      statistical vote from franc, restricted to the same candidates (+1 to its top pick when that
 *      beats the runner-up by more than 0.02).
 *   5. Leaving the site language needs a confident signal: the best other candidate must score at
 *      least 1 and strictly more than the site language. Without the site language among the
 *      candidates, the best candidate with score >= 1 wins, else the first one in policy order.
 * Output is always one of policy.languages, so the prompt never receives an unknown code.
 */

const SCRIPT_TESTS: Array<[Script, RegExp]> = [
  ['Latn', /\p{Script=Latin}/u],
  ['Cyrl', /\p{Script=Cyrillic}/u],
  ['Grek', /\p{Script=Greek}/u],
  ['Arab', /\p{Script=Arabic}/u],
  ['Hebr', /\p{Script=Hebrew}/u],
  ['Han', /\p{Script=Han}/u],
  ['Hang', /\p{Script=Hangul}/u],
];
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LETTER = /\p{L}/u;

/** Script of a language: its bundle when it has one, else a small built-in map, else Latin. */
const FALLBACK_SCRIPTS: Record<string, Script> = {
  zh: 'Han', ja: 'Jpan', ko: 'Hang', ar: 'Arab', he: 'Hebr', el: 'Grek', uk: 'Cyrl', bg: 'Cyrl', sr: 'Cyrl',
};

function scriptOf(code: string): Script {
  if (hasLocale(code)) return getLocale(code).detect.script;
  return FALLBACK_SCRIPTS[code] ?? 'Latn';
}

/** Letter counts per script. Han characters that sit next to kana are counted as Japanese. */
function countScripts(text: string): Map<Script, number> {
  const counts = new Map<Script, number>();
  let kana = 0;
  let han = 0;
  for (const ch of text) {
    if (!LETTER.test(ch)) continue;
    if (KANA.test(ch)) {
      kana++;
      continue;
    }
    const hit = SCRIPT_TESTS.find(([, rx]) => rx.test(ch));
    if (!hit) continue;
    if (hit[0] === 'Han') han++;
    else counts.set(hit[0], (counts.get(hit[0]) ?? 0) + 1);
  }
  if (kana > 0) counts.set('Jpan', kana + han);
  else if (han > 0) counts.set('Han', han);
  return counts;
}

/** Letters of a non-Latin script that make it the message's script even when Latin letters outnumber them. */
const NON_LATIN_MIN_LETTERS = 3;

/**
 * The script of the message. Latin letters inside a Cyrillic (or other) question are usually brand and
 * product names ("Ціна iPhone 15 Pro Max?"), so a non-Latin script with a few letters wins over Latin.
 */
function dominantScript(counts: Map<Script, number>): Script | undefined {
  let best: Script | undefined;
  let bestCount = 0;
  for (const [script, count] of counts) {
    if (script === 'Latn' || count < NON_LATIN_MIN_LETTERS) continue;
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  if (best) return best;
  for (const [script, count] of counts) {
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  return best;
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/’/g, "'");
}

function tokenize(text: string): string[] {
  return normalizeWord(text)
    .split(/[^\p{L}\p{M}']+/u)
    .map((token) => token.replace(/^'+|'+$/g, ''))
    .filter((token) => token.length > 0);
}

function lexicalScore(code: string, tokens: string[]): number {
  if (!hasLocale(code)) return 0;
  const { detect } = getLocale(code);
  const words = new Set(detect.words.map(normalizeWord));
  const letters = [...detect.letters];
  let score = 0;
  for (const token of tokens) {
    if (words.has(token)) score += 1;
    if (letters.some((letter) => token.includes(letter))) score += 2;
  }
  return score;
}

/** ISO 639-1 -> 639-3 for the languages franc is asked about. */
const ISO_639_3: Record<string, string> = {
  en: 'eng', uk: 'ukr', pl: 'pol', de: 'deu', fr: 'fra', it: 'ita', es: 'spa', pt: 'por',
  nl: 'nld', cs: 'ces', sk: 'slk', bg: 'bul', sr: 'srp',
};

const FRANC_MIN_LETTERS = 20;
const FRANC_MARGIN = 0.02;

/** The candidate franc prefers over the others, if it is clearly ahead; undefined otherwise. */
function francVote(text: string, candidates: string[]): string | undefined {
  const mapped = candidates.filter((code) => ISO_639_3[code] !== undefined);
  if (mapped.length < 2) return undefined;
  const only = mapped.map((code) => ISO_639_3[code] as string);
  const ranked = francAll(text, { only });
  const top = ranked[0];
  if (!top) return undefined;
  const runnerUp = ranked[1]?.[1] ?? 0;
  if (top[1] - runnerUp <= FRANC_MARGIN) return undefined;
  return mapped.find((code) => ISO_639_3[code] === top[0]);
}

function bestOf(codes: string[], scores: Map<string, number>): { code: string; score: number } | undefined {
  let best: { code: string; score: number } | undefined;
  for (const code of codes) {
    const score = scores.get(code) ?? 0;
    if (!best || score > best.score) best = { code, score };
  }
  return best;
}

/**
 * Language of a message, always one of policy.languages and never a NEVER_ANSWERED one, even when a
 * hand-made policy lists it. A string argument is the site language with the default policy (see languagePolicy).
 */
export function detectLanguage(text: string, policy: LanguagePolicy | string = DEFAULT_LANGUAGE): string {
  const given = typeof policy === 'string' ? languagePolicy(policy) : policy;
  const p: LanguagePolicy = { default: given.default, languages: given.languages.filter(answerable) };
  // The site language is always allowed; a hand-made policy that omits it falls back to its first language.
  const fallback = p.languages.includes(p.default) ? p.default : (p.languages[0] ?? DEFAULT_LANGUAGE);
  if (!text.trim()) return fallback;

  const counts = countScripts(text);
  const script = dominantScript(counts);
  if (!script) return fallback;

  const candidates = p.languages.filter((code) => scriptOf(code) === script);
  if (candidates.length === 0) return fallback;
  if (candidates.length === 1) return candidates[0] as string;

  const tokens = tokenize(text);
  const scores = new Map(candidates.map((code) => [code, lexicalScore(code, tokens)]));
  const letterCount = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (letterCount >= FRANC_MIN_LETTERS) {
    const vote = francVote(text, candidates);
    if (vote !== undefined) scores.set(vote, (scores.get(vote) ?? 0) + 1);
  }

  if (candidates.includes(p.default)) {
    const best = bestOf(candidates.filter((code) => code !== p.default), scores);
    const defaultScore = scores.get(p.default) ?? 0;
    return best && best.score >= 1 && best.score > defaultScore ? best.code : p.default;
  }
  const best = bestOf(candidates, scores);
  return best && best.score >= 1 ? best.code : (candidates[0] as string);
}
