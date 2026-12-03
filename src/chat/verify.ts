import { getLocale, notNameVocabulary } from '../locale/index.js';

/**
 * Guard against the worst failure mode of a reference assistant: a confident answer that names a
 * person who is not in the retrieved material at all. Rule 3 of the system prompt forbids it, and
 * a 4B model still does it - it answered "Довгунь" to a question about Ушенко, in the same tone it
 * uses when it is right. A wrong name is worse than a refusal, so it is checked outside the model.
 */

/**
 * Capitalised words that the answer uses as vocabulary rather than as a person's name, so they are no
 * name for the guard to check. The vocabulary lives in the locale bundles (notNames in src/locale/*.json),
 * and notNameVocabulary() returns its union over all of them:
 * - uk.json, prefixed (matched by the first four letters, so every case form is one entry): institutional
 *   vocabulary (institutions, bodies, documents), study vocabulary and calendar words (months);
 * - uk.json, whole: function words, pronouns, fixed forms and sentence openers the model capitalises;
 *   a prefix is wrong for them: "станом" would make "Станіслав" a service word, "наша" would make "Нашаров" one;
 * - en.json, whole: Latin tokens, English day and month names and English vocabulary;
 * - de.json, whole: German honorifics, which sit next to a real name in "Frau Maria Schulz".
 */
export function isNotName(word: string): boolean {
  const { prefixes, words } = notNameVocabulary();
  const lower = word.toLowerCase();
  return words.has(lower) || prefixes.some((prefix) => lower.startsWith(prefix));
}

/**
 * Stem used to look a name up in the context: three letters are dropped so that case endings do
 * not matter ("Шпатаря" -> "шпата", "Петра" -> "петр"), while a long name keeps enough of itself
 * that a different surname with the same opening ("Городецький" vs "Городинська") is not support.
 */
function nameStem(word: string): string {
  const lower = word.toLowerCase();
  return lower.slice(0, Math.max(4, lower.length - 3));
}

/** Distance of at most `max` edits, which forgives a misspelt name instead of raising an alarm. */
function closeEnough(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost);
      best = Math.min(best, current[j]!);
    }
    if (best > max) return false;
    previous = current;
  }
  return previous[b.length]! <= max;
}

/**
 * A capitalised word that opens a sentence, a list item or a quotation says nothing about being a
 * name - Ukrainian capitalises the first word of every sentence, and «Ветеринарна медицина» is a
 * quoted title. The cost is that a one-word invented name at the very start of a sentence passes;
 * a full name does not, because its second and third words are checked.
 */
function opensSentence(text: string, index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t') continue;
    return '.!?:;\n—–-*•«"“(['.includes(ch);
  }
  return true;
}

/** Languages that capitalise every noun, so one capitalised word proves nothing about a name. */
const CAPITALISING_LANGUAGES = new Set(['de', 'lb']);

/** Primary subtag only, so "de-AT" and "uk-UA" are judged by their language. */
function primaryLanguage(language: string | undefined): string {
  return (language ?? '').toLowerCase().split('-')[0]!;
}

/**
 * True when the word before or after this one, separated by spaces only, starts with a capital.
 * Spaces alone are required: "Dr.Patel" is not a pair of neighbouring words.
 */
function hasCapitalisedNeighbour(text: string, start: number, end: number): boolean {
  let before = start;
  while (before > 0 && text[before - 1] === ' ') before--;
  if (before < start) {
    let wordStart = before;
    while (wordStart > 0 && /[\p{L}'’-]/u.test(text[wordStart - 1]!)) wordStart--;
    if (wordStart < before && /\p{Lu}/u.test(text[wordStart]!)) return true;
  }
  let after = end;
  while (after < text.length && text[after] === ' ') after++;
  return after > end && /\p{Lu}/u.test(text[after] ?? '');
}

/**
 * Words in the answer that look like personal names but do not appear in the context. Sentence
 * openers, initials, short words and acronyms are ignored; a word counts as supported when its
 * stem occurs in the context, or when some context word is within two edits of it, so neither
 * declension nor a misspelt name raises a false alarm.
 */
export function unsupportedNames(
  answer: string,
  context: string,
  options: { question?: string; language?: string } = {},
): string[] {
  if (!context) return [];
  // The visitor's question is material too: "Who is Dr. Patel?" makes "Patel" a name the visitor gave.
  const haystack = `${context}\n${options.question ?? ''}`.toLowerCase();
  const contextWords = new Set(haystack.match(/\p{L}[\p{L}'’-]{3,}/gu) ?? []);
  const capitalisesNouns = CAPITALISING_LANGUAGES.has(primaryLanguage(options.language));
  const scripts = new Map<string, boolean>();
  const found = new Map<string, string>();
  for (const match of answer.matchAll(/\p{Lu}[\p{L}'’-]{3,}/gu)) {
    const word = match[0]!;
    const lower = word.toLowerCase();
    if (isNotName(word)) continue;
    // Acronyms and tokens like "PDF-файлів" are not names.
    if (/^\p{Lu}{2,}/u.test(word)) continue;
    if (opensSentence(answer, match.index)) continue;
    // German capitalises every noun, so only a word inside a run like "Hans Müller" can be a name.
    if (capitalisesNouns && !hasCapitalisedNeighbour(answer, match.index, match.index + word.length)) continue;
    // An English answer over Ukrainian material transliterates or translates its names
    // ("Chernivtsi", "Admissions Committee"); with no material in that script there is nothing to
    // compare against, so the word is not judged.
    if (!materialHasScript(haystack, word, scripts)) continue;
    if (haystack.includes(nameStem(word))) continue;
    if ([...contextWords].some((w) => closeEnough(lower, w, 2))) continue;
    found.set(lower, word);
  }
  return [...found.values()];
}

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Georgian', 'Hebrew', 'Arabic'] as const;
const SCRIPT_LETTER = Object.fromEntries(SCRIPTS.map((name) => [name, new RegExp(String.raw`\p{Script=${name}}`, 'gu')]));

/** True when at least a tenth of the material's letters share the word's script. */
function materialHasScript(haystack: string, word: string, cache: Map<string, boolean>): boolean {
  const script = SCRIPTS.find((name) => new RegExp(String.raw`^\p{Script=${name}}`, 'u').test(word));
  if (!script) return true;
  let has = cache.get(script);
  if (has === undefined) {
    const letters = haystack.match(/\p{L}/gu)?.length ?? 0;
    const own = haystack.match(SCRIPT_LETTER[script]!)?.length ?? 0;
    has = letters > 0 && own / letters >= 0.1;
    cache.set(script, has);
  }
  return has;
}

/**
 * Separator inside a number: "54-71-73", "15 000", "15,000", "9.00". A comma followed by a space is
 * a list ("2023, 2024"), not a group separator, so it is left out.
 */
const GROUP_SEPARATOR = String.raw`(?:[\s().\-–/:]{1,3}|[.,](?=\d))`;

/** Group separators between two digits are removed, so "+38 (0372) 54-71-73" reads as one number. */
const BETWEEN_DIGITS = new RegExp(String.raw`(?<=\d)${GROUP_SEPARATOR}(?=\d)`, 'gu');

const HOST_TLDS = ['com', 'org', 'net', 'edu', 'gov', 'io', 'info', 'biz', 'eu', 'ua', 'uk', 'de', 'pl', 'fr', 'es', 'it'];

/**
 * One pass over the answer: an e-mail and a URL are consumed before the number alternative runs,
 * so a digit inside them is never checked as a number of its own.
 */
const FACT_PATTERN = new RegExp(
  [
    String.raw`(?<email>[\w.+-]+@[\w-]+(?:\.[\w-]+)+)`,
    String.raw`(?<url>https?://\S+|www\.\S+)`,
    String.raw`(?<host>[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:${HOST_TLDS.join('|')})\b)`,
    String.raw`(?<number>\+?\(?\d+(?:${GROUP_SEPARATOR}\d+)*)`,
  ].join('|'),
  'giu',
);

/** Host of a link, lowercased and without scheme, "www." or path: the form the material is searched by. */
function hostOf(link: string): string {
  return link.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[\/?#]/)[0]!.toLowerCase();
}

/**
 * Facts in the answer that neither the material nor the question contains: numbers of three or more
 * digits, e-mail addresses and web hosts. An invented price, phone number or site is caught; a fact
 * written differently ("+38 (0372) 54-71-73" for "54-71-73") is not, because separators are ignored.
 */
export function unsupportedFacts(answer: string, context: string, question = ''): string[] {
  const haystack = `${context}\n${question}`.toLowerCase();
  const runs = numberRuns(`${context}\n${question}`);
  const facts = new Set<string>();
  for (const match of answer.matchAll(FACT_PATTERN)) {
    const { email, url, host, number } = match.groups!;
    if (email) {
      if (!haystack.includes(email.toLowerCase())) facts.add(email);
    } else if (url) {
      const link = url.replace(/[.,;:!?)]+$/, '');
      if (!haystack.includes(hostOf(link))) facts.add(link);
    } else if (host) {
      if (!haystack.includes(host.toLowerCase())) facts.add(host);
    } else if (number && !numberSupported(number.trim(), runs)) {
      facts.add(number.trim());
    }
  }
  return [...facts];
}

/** Separators inside one value (phone, time), as opposed to a range or a list of values. */
const INSIDE_VALUE = /(?<=\d)[\s().:]{1,3}(?=\d)/gu;

/**
 * Digit runs of the material, leading zeros dropped ("09:00" is "9:00"). Each run is taken twice:
 * with every separator removed ("54-71-73" -> "547173") and with ranges kept apart
 * ("9:00-18:00" -> "900", "1800"), because the answer may quote either half.
 */
function numberRuns(text: string): string[] {
  const joined = text.replace(BETWEEN_DIGITS, '').match(/\d+/g) ?? [];
  const apart = text.replace(INSIDE_VALUE, '').match(/\d+/g) ?? [];
  // A date in the answer is checked by its year, so the material's dates give theirs.
  const years = [...text.matchAll(/(?<!\d)\d{1,2}[./]\d{1,2}[./](\d{4}|\d{2})(?!\d)/g)].map((m) => m[1]!);
  return [...new Set([...joined, ...apart, ...years].map(stripZeros))];
}

function stripZeros(digits: string): string {
  return digits.replace(/^0+(?=\d)/, '');
}

const DATE = /^(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})$/;

/** true / false for a value of 3+ digits, undefined for one too short to say anything. */
function valueSupported(value: string, runs: string[]): boolean | undefined {
  // A date is often rewritten ("1 вересня 2024" -> "01.09.2024"), so only its year is checked.
  const date = DATE.exec(value.replace(/[()]/g, ''));
  const raw = date ? date[3]! : value.replace(/[.,]0{1,2}$/, '').replace(/\D/g, '');
  if (raw.length < 3) return undefined;
  const digits = stripZeros(raw);
  // Equal runs, or a long tail of one ("54-71-73" inside "+38 (0372) 54-71-73"); "500" inside
  // "1500" is a different price.
  return runs.some((run) => run === digits || (digits.length >= 5 && run.includes(digits)));
}

/**
 * A number token is supported as a whole, or as the values it lists: "2024–2025", "9:00–18:00",
 * "301, 302". A comma or space before exactly three digits is a thousands separator, not a list.
 */
function numberSupported(token: string, runs: string[]): boolean {
  const whole = valueSupported(token, runs);
  if (whole !== false) return true;
  const parts = token
    .split(/\s*[–—]\s*|\s+-\s+|,(?!\d{3}(?!\d))\s*|\/|\s+(?!\d{3}(?!\d))/u)
    .flatMap((part) => (/^\d{3,}(?:-\d{3,})+$/.test(part) ? part.split('-') : [part]))
    .filter(Boolean);
  if (parts.length < 2) return false;
  const results = parts.map((part) => valueSupported(part, runs));
  return results.every((result) => result !== false);
}

/** Refusal shown when a guard blocks an answer, in the answer's language (src/locale bundles). */
export function unsupportedReply(language: string): string {
  return getLocale(language).chat.nameRefusal;
}
