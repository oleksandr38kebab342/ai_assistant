import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { knowledgeConfigSchema } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { buildSitePack, DEFAULT_HTML, DEFAULT_SOURCE_TYPES, htmlFor } from '../../src/site/pack.js';
import { PLATFORM_PROFILES, type Platform } from '../../src/site/platforms.js';

const PLATFORMS = Object.keys(PLATFORM_PROFILES) as Platform[];

/** Every regex the pack ships, in the form the classifier compiles them (flag 'u'). */
function shippedPatterns(): { where: string; pattern: string }[] {
  const out: { where: string; pattern: string }[] = [];
  for (const rule of DEFAULT_SOURCE_TYPES) out.push({ where: 'DEFAULT_SOURCE_TYPES', pattern: rule.pattern });
  for (const platform of PLATFORMS) {
    const profile = PLATFORM_PROFILES[platform];
    for (const pattern of profile.exclude ?? []) out.push({ where: `${platform}.exclude`, pattern });
    for (const rule of profile.sourceTypes ?? []) out.push({ where: `${platform}.sourceTypes`, pattern: rule.pattern });
  }
  return out;
}

/** Every CSS selector the pack ships: the generic chrome and each platform's own selectors. */
function shippedSelectors(): { where: string; selector: string }[] {
  const out: { where: string; selector: string }[] = [];
  for (const selector of [...DEFAULT_HTML.removeSelectors, ...DEFAULT_HTML.contentSelectors, ...DEFAULT_HTML.titleSelectors]) {
    out.push({ where: 'DEFAULT_HTML', selector });
  }
  for (const platform of PLATFORMS) {
    const profile = PLATFORM_PROFILES[platform];
    for (const selector of [...(profile.contentSelectors ?? []), ...(profile.removeSelectors ?? []), ...(profile.titleSelectors ?? [])]) {
      out.push({ where: `${platform}`, selector });
    }
  }
  return out;
}

describe('shipped regexes and selectors (step C.3)', () => {
  it('every source-type and exclude pattern compiles with the classifier flag u', () => {
    const patterns = shippedPatterns();
    expect(patterns.length).toBeGreaterThan(10);
    for (const { where, pattern } of patterns) {
      expect(() => new RegExp(pattern, 'u'), `${where}: ${pattern}`).not.toThrow();
    }
  });

  it('every selector is accepted by cheerio', () => {
    const $ = cheerio.load('<body></body>');
    for (const { where, selector } of shippedSelectors()) {
      expect(() => $('body').find(selector), `${where}: ${selector}`).not.toThrow();
    }
  });
});

describe('built packs (step C.3)', () => {
  it.each(PLATFORMS)('a pack for %s passes the knowledge schema', (platform) => {
    const pack = buildSitePack({ url: 'https://example.com/', useSitemap: true, platform });
    expect(() => knowledgeConfigSchema.parse(pack.knowledge)).not.toThrow();
    expect(pack.knowledge.html.removeSelectors).toEqual(expect.arrayContaining(PLATFORM_PROFILES[platform].removeSelectors ?? []));
  });

  it('without a platform the pack carries the generic html rules and URL rules', () => {
    const pack = buildSitePack({ url: 'https://example.com/', useSitemap: false });
    expect(pack.knowledge.html.contentSelectors).toEqual(DEFAULT_HTML.contentSelectors);
    expect(pack.knowledge.html.removeSelectors).toEqual(DEFAULT_HTML.removeSelectors);
    expect(pack.knowledge.sourceTypes).toEqual(DEFAULT_SOURCE_TYPES);
    expect(pack.knowledge.exclude).toEqual([]);
  });

  it('merges a platform profile in front of the generic rules, without repeats', () => {
    const pack = buildSitePack({ url: 'https://example.com/', useSitemap: false, platform: 'wordpress' });
    const html = pack.knowledge.html;
    expect(html.contentSelectors.slice(0, 4)).toEqual(['.entry-content', 'article', '#primary', 'main']);
    expect(new Set(html.contentSelectors).size).toBe(html.contentSelectors.length);
    expect(html.contentSelectors).toContain('[role=main]');
    expect(html.removeSelectors).toEqual(expect.arrayContaining(['.sharedaddy', '#comments', 'ul.menu']));
    expect(new Set(html.removeSelectors).size).toBe(html.removeSelectors.length);
    expect(pack.knowledge.exclude).toEqual(PLATFORM_PROFILES.wordpress.exclude);
  });

  it('puts the platform URL rules before the generic ones', () => {
    const pack = buildSitePack({ url: 'https://example.com/', useSitemap: false, platform: 'wordpress' });
    const rules = pack.knowledge.sourceTypes;
    expect(rules[0]).toEqual({ pattern: '^/\\d{4}/\\d{2}/', type: 'news' });
    expect(rules.slice(1)).toEqual(DEFAULT_SOURCE_TYPES);
  });

  it('lists every title selector once, with the bare h1 last', () => {
    const titles = htmlFor('drupal').titleSelectors;
    expect(titles).toEqual([...new Set(titles)]);
    expect(titles.at(-1)).toBe('h1');
  });
});

describe('generic URL classification (step C.3)', () => {
  const classifier = new UrlClassifier(DEFAULT_SOURCE_TYPES, [], 'page');

  it.each([
    ['/novyny/zapusk-kursu/', 'news'],
    ['/blog/', 'news'],
    ['/events/open-day/', 'news'],
    ['/kontakty/', 'contact'],
    ['/contact/', 'contact'],
    ['/faq/', 'faq'],
    ['/tsiny/', 'price'],
    ['/prices/bachelor/', 'price'],
    ['/dokumenty/nakaz-12/', 'rules'],
    // Software sites keep documentation under /docs/; it is not regulations.
    ['/docs/', 'page'],
    ['/pro-nas/', 'page'],
  ])('classifies %s as %s', (path, type) => {
    expect(classifier.sourceType(path)).toBe(type);
  });

  it('matches whole path segments only, so "blogger" or "newsletter" are not news', () => {
    expect(classifier.match('/bloggers/')).toBeUndefined();
    expect(classifier.match('/newsletter/')).toBeUndefined();
  });
});

describe('platform excludes match whole path segments', () => {
  it('Drupal excludes /user/ and /admin, not /users-guide/ or /administration/', async () => {
    const { PLATFORM_PROFILES: profiles } = await import('../../src/site/platforms.js');
    const patterns = (profiles.drupal.exclude ?? []).map((p) => new RegExp(p, 'u'));
    const excluded = (path: string) => patterns.some((r) => r.test(path));
    expect(excluded('/user/login')).toBe(true);
    expect(excluded('/admin')).toBe(true);
    expect(excluded('/administration/')).toBe(false);
    expect(excluded('/users-guide/')).toBe(false);
    expect(excluded('/search-results/')).toBe(false);
  });
});
