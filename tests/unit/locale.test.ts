import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { availableLocales, format, getLocale, hasLocale, primaryLanguage } from '../../src/locale/index.js';

const GROUPS = ['chat', 'errors', 'widget', 'page'] as const;
/** chat keys a language may leave to en: a language with no reply pool of its own gets en's, by design (attitude.ts replyPool). */
const OPTIONAL_CHAT = ['injectionReplies', 'offtopicReplies'];
const en = getLocale('en');
const NON_EN = availableLocales().filter((code) => code !== 'en');

function rawBundle(code: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(new URL(`../../src/locale/${code}.json`, import.meta.url), 'utf8'));
}

describe('locale bundles', () => {
  it('every bundle loads under its own code, and the shipped languages are present', () => {
    expect(availableLocales()).toEqual(['de', 'en', 'pl', 'uk']);
    for (const code of availableLocales()) expect(getLocale(code).code).toBe(code);
  });

  it.each(NON_EN)('%s merged bundle has every message key of en, all non-empty', (code) => {
    const bundle = getLocale(code);
    for (const group of GROUPS) {
      expect(Object.keys(bundle[group]).sort(), group).toEqual(Object.keys(en[group]).sort());
      for (const value of Object.values(bundle[group])) expect(value.length).toBeGreaterThan(0);
    }
  });

  it.each(NON_EN)('%s file itself is complete, so no text comes from en, except the refusal pools', (code) => {
    const raw = rawBundle(code);
    for (const group of GROUPS) {
      const required = Object.keys(en[group]).filter((key) => !(group === 'chat' && OPTIONAL_CHAT.includes(key))).sort();
      expect(Object.keys(raw[group] ?? {}).filter((key) => required.includes(key)).sort(), group).toEqual(required);
    }
  });

  it.each(availableLocales())('%s smalltalk fragments compile with the flags used by the matcher', (code) => {
    const { smalltalk } = getLocale(code);
    for (const fragment of [...smalltalk.greetings, ...smalltalk.reactions, ...smalltalk.chitchat]) {
      expect(() => new RegExp(fragment, 'iu'), fragment).not.toThrow();
    }
  });
});

describe('locale helpers', () => {
  it('primaryLanguage takes the lowercase primary subtag', () => {
    expect(primaryLanguage('uk-UA')).toBe('uk');
    expect(primaryLanguage('EN')).toBe('en');
    expect(primaryLanguage(' de_AT ')).toBe('de');
  });

  it('getLocale falls back to en for a language without a bundle', () => {
    expect(hasLocale('ceb')).toBe(false);
    expect(hasLocale('pl-PL')).toBe(true);
    expect(getLocale('xx').code).toBe('en');
    expect(getLocale('xx-YY').code).toBe('en');
  });

  it('format replaces {key} placeholders and keeps the ones it has no value for', () => {
    expect(format(en.errors.rate_limited, { seconds: 30 })).toBe('Too many requests. Please try again in 30 s.');
    expect(format('{a} and {b}', { a: 'x' })).toBe('x and {b}');
    expect(format('no placeholders', {})).toBe('no placeholders');
  });
});
