import { describe, expect, it } from 'vitest';
import { detectLanguage, languagePolicy, type LanguagePolicy } from '../../src/chat/language.js';
import { languageName } from '../../src/locale/index.js';
import { isStorableQuestion } from '../../src/chat/unanswered.js';
import { isNoAnswer, systemPrompt } from '../../src/chat/prompt.js';
import { terms } from '../../src/rag/sparse.js';
import { RUSSIAN_PHRASES, SHORT_PHRASES } from './support/language-corpus.js';

const SITE_LANGUAGES = ['uk', 'en', 'pl'] as const;

/** Every corpus phrase with the language it was written in. */
const CORPUS: Array<[string, string]> = Object.entries(SHORT_PHRASES).flatMap(([lang, phrases]) =>
  phrases.map((phrase): [string, string] => [lang, phrase]),
);

describe('language detection', () => {
  it.each(SITE_LANGUAGES)('site language %s: its own phrases come back as %s and overall accuracy is at least 90%%', (site) => {
    const policy: LanguagePolicy = { default: site, languages: [...SITE_LANGUAGES] };
    const correct = CORPUS.filter(([lang, phrase]) => detectLanguage(phrase, policy) === lang).length;
    expect(correct / CORPUS.length).toBeGreaterThanOrEqual(0.9);

    for (const phrase of SHORT_PHRASES[site]) expect(detectLanguage(phrase, policy), phrase).toBe(site);
  });

  // The visitor is answered in the language they wrote in, not in the site's.
  it.each(['uk', 'en', 'pl', 'de'])('a %s site recognises the visitor language in every one of the 55 phrases', (site) => {
    const policy = languagePolicy(site);
    const right = CORPUS.filter(([language, phrase]) => detectLanguage(phrase, policy) === language).length;
    expect(right).toBe(CORPUS.length);
  });

  // The assistant does not answer in Russian: a Russian question is answered in Ukrainian, on any site,
  // even when the site config lists ru or names it as the site language.
  it.each([
    ['uk', languagePolicy('uk')],
    ['en', languagePolicy('en')],
    ['pl with ru listed', languagePolicy('pl', ['ru'])],
    ['ru', languagePolicy('ru')],
    ['hand-made with ru', { default: 'ru', languages: ['ru', 'uk', 'en'] }],
  ] as Array<[string, LanguagePolicy]>)('never answers in Russian: a %s site answers Russian questions in Ukrainian', (_name, policy) => {
    for (const phrase of RUSSIAN_PHRASES) expect(detectLanguage(phrase, policy), phrase).toBe('uk');
    expect(detectLanguage('Какие специальности есть на бакалавриате?', policy)).toBe('uk');
  });

  it('never lets ru into a policy, and replaces a Russian site language with uk', () => {
    expect(languagePolicy('pl', ['ru']).languages).not.toContain('ru');
    expect(languagePolicy('ru-RU')).toMatchObject({ default: 'uk' });
    expect(languagePolicy('ru').languages).not.toContain('ru');
  });

  it('an English site answers a Ukrainian question in Ukrainian', () => {
    expect(detectLanguage('Скільки коштує навчання?', languagePolicy('en'))).toBe('uk');
    expect(detectLanguage('Як подати скаргу на дорогу?', languagePolicy('en'))).toBe('uk');
  });

  it('follows a longer question in a language without texts (French, Spanish, Italian)', () => {
    const policy = languagePolicy('uk');
    expect(detectLanguage("Quels sont vos horaires d'ouverture le samedi ?", policy)).toBe('fr');
    expect(detectLanguage('¿Cuánto cuesta la matrícula para estudiantes extranjeros?', policy)).toBe('es');
    expect(detectLanguage('Quanto costa il biglietto per il museo?', policy)).toBe('it');
  });

  it('a short Latin message with no evidence on a Cyrillic site falls back to English, not to the first bundle', () => {
    expect(detectLanguage('Bonjour', languagePolicy('uk'))).toBe('en');
  });

  it.each(['Ціна iPhone 15 Pro Max?', 'Яка ціна MacBook Air M3?', 'iPhone 15 ціна'])(
    'keeps a Cyrillic question with Latin brand names in Cyrillic: %s',
    (phrase) => {
      expect(detectLanguage(phrase, languagePolicy('uk'))).toBe('uk');
      expect(detectLanguage(phrase, { default: 'en', languages: ['en', 'uk', 'ru'] })).toBe('uk');
    },
  );

  it('still treats a Latin question with one Cyrillic letter run below the threshold as Latin', () => {
    expect(detectLanguage('Where is the office of Іа?', languagePolicy('uk'))).toBe('en');
  });

  it('never returns a code outside policy.languages', () => {
    const policies: LanguagePolicy[] = [
      languagePolicy('uk'),
      languagePolicy('en'),
      languagePolicy('pl', ['de', 'ru']),
      languagePolicy('de', ['fr', 'zh', 'ja']),
      languagePolicy('ru', ['uk']),
      { default: 'uk', languages: ['uk', 'en', 'ru', 'pl'] },
    ];
    const samples = [...CORPUS.map(([, phrase]) => phrase), '在哪里？', 'はどこですか？', 'Où se trouve l’institut ?', '123 ?!', ''];
    for (const policy of policies) {
      for (const sample of samples) {
        expect(policy.languages, sample).toContain(detectLanguage(sample, policy));
      }
    }
  });

  it.each([
    ['Wo befindet sich das Institut in dieser Stadt?', 'de'],
    ['Où se trouve l’institut dans cette ville ?', 'fr'],
    ['Where is the institute located in this city?', 'en'],
    ['你们的学院在哪里？', 'zh'],
    ['学院はどこにありますか？', 'ja'],
  ])('longer sentences with German, French, Chinese and Japanese allowed: %s is %s', (text, expected) => {
    expect(detectLanguage(text, languagePolicy('en', ['de', 'fr', 'zh', 'ja']))).toBe(expected);
  });

  it('recognises longer Ukrainian sentences', () => {
    expect(detectLanguage('Які спеціальності є на бакалавраті?', 'uk')).toBe('uk');
    expect(detectLanguage('Скільки коштує навчання в інституті?', 'uk')).toBe('uk');
  });

  it('keeps the site language when a message gives no evidence for another allowed language', () => {
    const policy = languagePolicy('pl', ['en']);
    expect(detectLanguage('xyz qwerty', policy)).toBe('pl');
    expect(detectLanguage('   ', policy)).toBe('pl');
    expect(detectLanguage('ok', policy)).toBe('pl');
  });

  it('names a language only when it has a bundle', () => {
    expect(languageName('ceb')).toBeUndefined();
    expect(languageName('pl')).toBe('Polish');
  });
});

describe('language-neutral prompt', () => {
  it('does not contain institute-specific facts', () => {
    for (const tone of ['polite', 'sharp'] as const) {
      const prompt = systemPrompt('Example', tone, 'uk');
      expect(prompt).not.toContain('Сторожинецька');
      expect(prompt).not.toContain('Рябий');
    }
  });

  it('uses the neutral English prompt for non-Ukrainian sites', () => {
    const prompt = systemPrompt('Example', 'sharp', 'en');
    expect(prompt).toMatch(/Answer in the same language/i);
    expect(prompt).toContain('NO_ANSWER:');
    expect(prompt).not.toContain('sharp-tongued');
  });

  it('names a detected language without texts in the prompt, never by its code', () => {
    const prompt = systemPrompt('Example', 'polite', 'uk', 120, 'fr');
    expect(prompt).toContain('Answer in French.');
    expect(prompt).not.toMatch(/Answer in fr\b/);
  });

  it('has no Cyrillic at all for an English site, in either tone', () => {
    for (const tone of ['polite', 'sharp'] as const) {
      expect(systemPrompt('Example', tone, 'en')).not.toMatch(/\p{Script=Cyrillic}/u);
    }
  });

  it('keeps the persona and the fact rules for the Ukrainian sharp tone', () => {
    const prompt = systemPrompt('Example', 'sharp', 'uk');
    expect(prompt).toContain('sharp-tongued');
    expect(prompt).toContain('FACT RULES');
    expect(prompt).toContain('NO_ANSWER:');
  });

  it('never puts a raw language code into the prompt', () => {
    const prompt = systemPrompt('X', 'polite', 'en', 120, 'ceb');
    expect(prompt).not.toContain('ceb');
    expect(prompt).toContain('same language');
  });

  it('names the site language instead of its code', () => {
    const prompt = systemPrompt('X', 'polite', 'uk-UA');
    expect(prompt).toContain('Ukrainian');
    expect(prompt).not.toContain('(uk');
  });

  it('names the answer language when one is given', () => {
    expect(systemPrompt('X', 'polite', 'en', 120, 'pl')).toContain('Answer in Polish');
  });
});

describe('language-neutral guards', () => {
  it('keeps English questions with configured topics', () => {
    expect(isStorableQuestion('Do you offer a master program in physics?', ['master', 'physics'])).toBe(true);
    expect(isStorableQuestion('What is the weather tomorrow?', ['master'])).toBe(false);
  });

  it('recognises a no-answer marker in any language', () => {
    expect(isNoAnswer('NO_ANSWER: Diese Information steht nicht auf der Website.')).toBe(true);
    expect(isNoAnswer('NO_ANSWER: This is not in the materials.')).toBe(true);
  });
});

describe('language-neutral sparse terms', () => {
  it('does not truncate Latin words as if they were Ukrainian', () => {
    expect(terms('institute international')).toEqual(['institute', 'international']);
  });

  it('still stems Ukrainian words', () => {
    expect(terms('директора')).toEqual(['директ']);
  });
});
