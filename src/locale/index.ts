import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * The site language used when nothing else says otherwise, in the modules localised so far (chat,
 * http, locale, admin). Older 'uk' literals remain in site/pack.ts, config/knowledge.ts and
 * knowledge/chunker.ts.
 */
export const DEFAULT_LANGUAGE = 'uk';

/** Script of a language's letters, as used by the detector. */
const SCRIPTS = ['Latn', 'Cyrl', 'Grek', 'Arab', 'Hebr', 'Han', 'Jpan', 'Hang'] as const;
export type Script = (typeof SCRIPTS)[number];

const text = z.string().min(1);

const chatMessages = z
  .object({
    nameRefusal: text,
    emptyAnswer: text,
    blockedAnswer: text,
    queuedForAdmin: text,
    /** No word of the question occurs in the site data, so the model was not asked. */
    notInMaterials: text,
    /** Opens a list answer that the server put together from the site's pages. */
    listIntro: text,
    /** Fixed replies to an attack on the assistant (injection, role-play, a request for its rules). Firm, no profanity. */
    injectionReplies: z.array(text).min(1),
    /** Fixed replies to an off-topic question (sport, politics, homework), given without asking the model. Firm, no profanity. */
    offtopicReplies: z.array(text).min(1),
  })
  .strict();

const errorMessages = z
  .object({
    llm_busy: text,
    client_closed: text,
    llm_timeout: text,
    llm_unavailable: text,
    search_unavailable: text,
    internal_error: text,
    rate_limited: text,
    /** A second chat request from an address that already has one generation running. */
    client_busy: text,
    /** Request validation: the question is empty, too long ({max}), the conversation id is malformed, the body is too large or not valid. */
    message_empty: text,
    message_too_long: text,
    invalid_conversation: text,
    body_too_large: text,
    invalid_request: text,
  })
  .strict();

const widgetMessages = z
  .object({
    title: text,
    subtitle: text,
    greeting: text,
    placeholder: text,
    inputLabel: text,
    send: text,
    stop: text,
    newChat: text,
    close: text,
    open: text,
    typing: text,
    sources: text,
    sourceFallback: text,
    retry: text,
    note: text,
    stopped: text,
    failed: text,
    connectionLost: text,
    navLabel: text,
  })
  .strict();

const pageMessages = z
  .object({
    title: text,
    subtitle: text,
    home: text,
    heading: text,
    intro: text,
    note: text,
    sorry: text,
  })
  .strict();

/** Every text the bundle must have for a complete language; en.json is required to satisfy it. */
const completeMessages = z.object({
  chat: chatMessages,
  errors: errorMessages,
  widget: widgetMessages,
  page: pageMessages,
});

const detectSchema = z
  .object({
    script: z.enum(SCRIPTS),
    /** Letters that occur in this language and rarely elsewhere; a token containing one is strong evidence. */
    letters: z.string(),
    /** Frequent short function and question words, lowercase. */
    words: z.array(text).min(1),
  })
  .strict();

/**
 * Capitalised words that are vocabulary, not a person's name; see chat/verify.ts. A declinable word
 * is listed once in its nominative form and matched by the first prefixLength letters, so every
 * case form shares the entry. Words matched whole are lowercase.
 */
const notNamesSchema = z
  .object({
    /** How many leading letters of a `prefixed` word are compared: every case form shares them ("Вчена", "Вченої"). */
    prefixLength: z.number().int().min(2),
    /** Declinable vocabulary matched by its first prefixLength letters. */
    prefixed: z.array(text),
    /**
     * Words matched whole, lowercase: function words, fixed forms, and words whose prefix would also be a name's
     * ("станом" vs "Станіслав", "наша" vs "Нашаров"), and Latin tokens and English vocabulary.
     */
    whole: z.array(text),
  })
  .strict()
  .superRefine((notNames, ctx) => {
    // An entry shorter than prefixLength can never match, so it is a mistake in the bundle, not a silent no-op.
    notNames.prefixed.forEach((word, index) => {
      if (word.length < notNames.prefixLength) {
        ctx.addIssue({
          code: 'custom',
          path: ['prefixed', index],
          message: `prefixed entry "${word}" is shorter than prefixLength ${notNames.prefixLength}, so it could never match`,
        });
      }
    });
  });

const smalltalkSchema = z
  .object({
    /** Regex source fragments, compiled with the flags "iu" and matched against the whole message. */
    greetings: z.array(text).min(1),
    reactions: z.array(text).min(1),
    chitchat: z.array(text).min(1),
  })
  .strict();

const personaSchema = z
  .object({
    prompt: z.array(text).min(1),
    /** The persona's own replies to an attack; used when the tone is this persona (see attitude.ts replyPool). */
    injectionReplies: z.array(text).min(1).optional(),
    /** The persona's own replies to an off-topic question; used when the tone is this persona. */
    offtopicReplies: z.array(text).min(1).optional(),
    page: pageMessages.partial().optional(),
  })
  .strict();

const REGEX_FLAGS = 'iu';
const REWRITE_FLAGS = 'giu';

/**
 * Routing rules of the retrieval layer, written in the site language (the index is in that language).
 * A regex source is compiled with the flags "iu", a rewrite pattern with "giu"; every source is checked
 * here, so a bad one fails at load and names its path. A bundle without this section has no routes.
 */
const retrievalSchema = z
  .object({
    /** "Хто директор?": who holds a role; the question is also searched among the staff pages. */
    personQuestion: text.optional(),
    /** "Які є спеціальності?": a short general question about the programmes. */
    programmeOverview: text.optional(),
    /** A question that names a department; it does not take the programme-overview route. */
    namesDepartment: text.optional(),
    /** "Скільки коштує навчання?" without a level: one price table per level. */
    priceOverview: text.optional(),
    /** A question that names a level is answered by general retrieval, which finds that one table. */
    namesLevel: text.optional(),
    /** "Де дізнатися…": the visitor wants the page, so the navigation page is not demoted. */
    navigational: text.optional(),
    /** Words that point back at the previous turn ("він", "там"); a short follow-up with one is continued. */
    anaphora: text.optional(),
    /** Levels of study, level -> regex source. A programme overview that names one level is about that level only. */
    studyLevels: z.record(z.string().min(1), text).optional(),
    /** The fixed wording of a programme overview per level; the key "general" is used for any other overview. */
    overviewQuestions: z.record(z.string().min(1), text).optional(),
    /** Colloquial phrasings rewritten before retrieval and generation; the replacement may use $1, $2 for the groups. */
    rewrites: z
      .array(
        z
          .object({
            pattern: text,
            replacement: z.string(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .superRefine((retrieval, ctx) => {
    const check = (source: string, flags: string, path: (string | number)[]) => {
      try {
        new RegExp(source, flags);
      } catch (e) {
        ctx.addIssue({ code: 'custom', path, message: `not a valid regular expression: ${(e as Error).message}` });
      }
    };
    const single = ['personQuestion', 'programmeOverview', 'namesDepartment', 'priceOverview', 'namesLevel', 'navigational', 'anaphora'] as const;
    for (const key of single) {
      const source = retrieval[key];
      if (source !== undefined) check(source, REGEX_FLAGS, [key]);
    }
    for (const [level, source] of Object.entries(retrieval.studyLevels ?? {})) {
      check(source, REGEX_FLAGS, ['studyLevels', level]);
    }
    (retrieval.rewrites ?? []).forEach((rule, index) => check(rule.pattern, REWRITE_FLAGS, ['rewrites', index, 'pattern']));
  });

/**
 * One locale file. Only en is complete; for the other languages chat, errors, widget and page may be
 * partial and the loader fills the gaps from en.
 */
export const localeBundleSchema = z
  .object({
    code: z.string().regex(/^[a-z]{2,3}$/),
    /** English name, used in the prompt ("Answer in German"). */
    name: text,
    nativeName: text,
    detect: detectSchema,
    chat: chatMessages.partial(),
    smalltalk: smalltalkSchema,
    errors: errorMessages.partial(),
    widget: widgetMessages.partial(),
    page: pageMessages.partial(),
    /** Capitalised words that are vocabulary, not a person's name; see chat/verify.ts. */
    notNames: notNamesSchema.optional(),
    personas: z.record(z.string(), personaSchema).optional(),
    /** Routing rules of the retrieval layer, in the site language; see rag/turn-rules.ts. */
    retrieval: retrievalSchema.optional(),
  })
  .strict();

type ParsedBundle = z.infer<typeof localeBundleSchema>;
type CompleteMessages = z.infer<typeof completeMessages>;

/** The merged, complete shape every caller gets: partial bundles are already filled from en. */
export type LocaleBundle = Omit<ParsedBundle, 'chat' | 'errors' | 'widget' | 'page'> & CompleteMessages;

const BUNDLE_DIR = new URL('.', import.meta.url);

function issuesOf(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || 'bundle'}: ${i.message}`).join('; ');
}

function mergeMessages(base: CompleteMessages, bundle: ParsedBundle): CompleteMessages {
  return {
    chat: { ...base.chat, ...bundle.chat },
    errors: { ...base.errors, ...bundle.errors },
    widget: { ...base.widget, ...bundle.widget },
    page: { ...base.page, ...bundle.page },
  };
}

function loadBundles(): { bundles: Map<string, LocaleBundle>; en: LocaleBundle } {
  const parsed = new Map<string, { file: string; bundle: ParsedBundle }>();
  const files = readdirSync(BUNDLE_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();

  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(new URL(file, BUNDLE_DIR), 'utf8'));
    } catch (e) {
      throw new Error(`Locale bundle ${file} is not valid JSON: ${(e as Error).message}`);
    }
    const result = localeBundleSchema.safeParse(raw);
    if (!result.success) throw new Error(`Invalid locale bundle ${file}: ${issuesOf(result.error)}`);

    const expected = file.slice(0, -'.json'.length);
    if (result.data.code !== expected) {
      throw new Error(`Locale bundle ${file} declares code "${result.data.code}"; the code must equal the file name`);
    }
    parsed.set(result.data.code, { file, bundle: result.data });
  }

  const enEntry = parsed.get('en');
  if (!enEntry) throw new Error('Locale bundle en.json is missing; en is the fallback for every language');
  const enComplete = completeMessages.safeParse(enEntry.bundle);
  if (!enComplete.success) {
    throw new Error(`Locale bundle ${enEntry.file} must be complete: ${issuesOf(enComplete.error)}`);
  }
  const enMessages = enComplete.data;

  const bundles = new Map<string, LocaleBundle>();
  for (const [code, { bundle }] of parsed) {
    const messages = code === 'en' ? enMessages : mergeMessages(enMessages, bundle);
    bundles.set(code, { ...bundle, ...messages });
  }
  const en = bundles.get('en');
  if (!en) throw new Error('Locale bundle en.json did not load');
  return { bundles, en };
}

const LOADED = loadBundles();
const BUNDLES = LOADED.bundles;
const EN = LOADED.en;

/** Primary language subtag, lowercase: "uk-UA" -> "uk", "EN" -> "en". */
export function primaryLanguage(locale: string): string {
  return (locale.trim().split(/[-_]/)[0] ?? '').toLowerCase();
}

export function hasLocale(code: string): boolean {
  return BUNDLES.has(primaryLanguage(code));
}

/** Codes of every language that has a bundle, sorted. */
export function availableLocales(): string[] {
  return [...BUNDLES.keys()].sort();
}

/** The bundle for a language, or en when the language has none. */
export function getLocale(code: string): LocaleBundle {
  return BUNDLES.get(primaryLanguage(code)) ?? EN;
}

/** English name for the prompt; undefined for a code without a bundle (never the raw code). */
export function languageName(code: string): string | undefined {
  return BUNDLES.get(primaryLanguage(code))?.name;
}

/** Name-guard vocabulary: prefixes are lowercase stems of declinable words, words are lowercase whole words. */
type NotNameVocabulary = { prefixes: string[]; words: Set<string> };

/**
 * The union over every loaded bundle, not the bundle of the answer's language. The name guard reads the
 * language of an answer, and that detection is unreliable on short text, so a word judged by one bundle
 * could slip through. A word of one language does not collide with another script's vocabulary, so the
 * union costs nothing and a wrong detection cannot let a word through.
 */
function buildNotNameVocabulary(): NotNameVocabulary {
  const prefixes = new Set<string>();
  const words = new Set<string>();
  for (const bundle of BUNDLES.values()) {
    const notNames = bundle.notNames;
    if (!notNames) continue;
    for (const word of notNames.prefixed) prefixes.add(word.toLowerCase().slice(0, notNames.prefixLength));
    for (const word of notNames.whole) words.add(word.toLowerCase());
  }
  return { prefixes: [...prefixes], words };
}

const NOT_NAME_VOCABULARY = buildNotNameVocabulary();

/** Vocabulary that a capitalised word may have without being a name, from all bundles. Computed once; do not mutate. */
export function notNameVocabulary(): NotNameVocabulary {
  return NOT_NAME_VOCABULARY;
}

/** Replaces each {key} in the template with values[key]; keys without a value stay as written. */
export function format(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  );
}
