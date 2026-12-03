import { getLocale, hasLocale, primaryLanguage, type LocaleBundle } from '../locale/index.js';
import { languagePolicy } from '../chat/language.js';
import type { SiteConfig } from './config.js';

/** A ?lang= value longer than this is not a language code and is ignored. */
const MAX_LANG_QUERY = 16;

/**
 * The ?lang= query value, or undefined when it is missing or not a single short string. Arrays
 * (?lang=a&lang=b), objects and over-long values are ignored rather than rejected.
 */
export function requestedLang(query: unknown): string | undefined {
  if (!query || typeof query !== 'object') return undefined;
  const value = (query as Record<string, unknown>).lang;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LANG_QUERY) return undefined;
  return value;
}

/**
 * Languages the assistant may answer in: the same policy the chat detector uses (chat/language.ts).
 */
function allowedLanguages(site: SiteConfig): Set<string> {
  return new Set(languagePolicy(site.locale, site.languages).languages);
}

/**
 * The language the widget and the page show. A requested language is used only when the site allows
 * it and a bundle exists for it; otherwise the site language. A site language without a bundle
 * falls back to en, which is the language the texts actually come from.
 */
export function resolveUiLanguage(site: SiteConfig, requested: string | undefined): string {
  // The policy default, not the raw locale: a site language the assistant never answers in is replaced there.
  const siteLanguage = languagePolicy(site.locale, site.languages).default;
  const candidate = requested === undefined ? undefined : primaryLanguage(requested);
  const chosen = candidate && allowedLanguages(site).has(candidate) && hasLocale(candidate) ? candidate : siteLanguage;
  return hasLocale(chosen) ? chosen : 'en';
}

interface UiTexts {
  widget: LocaleBundle['widget'];
  page: LocaleBundle['page'];
}

/**
 * The UI texts of one language. On an sharp-tone site the persona's page texts for that language
 * replace the generic page texts; a language without persona texts keeps the generic ones.
 */
export function uiTexts(site: SiteConfig, language: string): UiTexts {
  const bundle = getLocale(language);
  const persona = site.chat.tone === 'sharp' ? bundle.personas?.sharp?.page : undefined;
  return { widget: bundle.widget, page: { ...bundle.page, ...persona } };
}
