import { describe, expect, it } from 'vitest';
import { categoryFromPath, documentIdFromPath, toSitePath, UrlClassifier } from '../../src/knowledge/classifier.js';
import { chunkPointId, uuidV5 } from '../../src/qdrant/ids.js';

describe('url helpers', () => {
  it('builds stable document ids from paths', () => {
    expect(documentIdFromPath('/pro-instytut/kontakty/')).toBe('pro-instytut/kontakty');
    expect(documentIdFromPath('/')).toBe('home');
    expect(documentIdFromPath('/courses/b2/index.html')).toBe('courses/b2');
  });

  // A broken %-sequence in a link used to throw, and the crawler reported the page as a fetch error.
  it('keeps a malformed percent-encoding instead of throwing', () => {
    expect(() => documentIdFromPath('/a%zz/')).not.toThrow();
    expect(documentIdFromPath('/a%zz/')).toBe('a%zz');
    expect(documentIdFromPath('/%D0%BA%D0%B0%D1%84%D0%B5%D0%B4%D1%80%D0%B0/')).toBe('кафедра');
  });

  it('normalizes URLs to site paths', () => {
    expect(toSitePath('https://ptcsi.chnu.edu.ua/novyny/?x=1#top')).toBe('/novyny/');
    expect(toSitePath('/courses/b2/index.html')).toBe('/courses/b2/');
    expect(toSitePath('courses/b2')).toBe('/courses/b2');
  });

  it('derives category from the first path segment', () => {
    expect(categoryFromPath('/novyny/zahalni-novyny/x/')).toBe('novyny');
    expect(categoryFromPath('/')).toBe('home');
  });
});

describe('UrlClassifier', () => {
  const classifier = new UrlClassifier(
    [
      { pattern: '^/novyny/', type: 'news' },
      { pattern: '/kontakty/', type: 'contact' },
    ],
    ['/page-\\d+/$', '^/poshuk/'],
    'page',
  );

  it('uses the first matching rule, then the default type', () => {
    expect(classifier.sourceType('/novyny/a/')).toBe('news');
    expect(classifier.sourceType('/pro-instytut/kontakty/')).toBe('contact');
    expect(classifier.sourceType('/studentu/')).toBe('page');
  });

  it('excludes listing and search pages', () => {
    expect(classifier.isExcluded('/novyny/page-2/')).toBe(true);
    expect(classifier.isExcluded('/poshuk/')).toBe(true);
    expect(classifier.isExcluded('/novyny/a/')).toBe(false);
  });
});

describe('point ids', () => {
  it('are deterministic RFC 4122 v5 UUIDs', () => {
    const id = chunkPointId('course-b2', 0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(chunkPointId('course-b2', 0)).toBe(id);
    expect(chunkPointId('course-b2', 1)).not.toBe(id);
  });

  it('match the reference implementation', () => {
    // uuid.v5('www.example.com', DNS namespace) from RFC 4122 examples / uuid package
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });
});
