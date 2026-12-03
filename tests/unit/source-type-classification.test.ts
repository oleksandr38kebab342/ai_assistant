import { describe, expect, it } from 'vitest';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import type { ParsedHtml } from '../../src/knowledge/parser.js';
import { processItem, type PipelineContext, type RawItem } from '../../src/knowledge/pipeline.js';
import type { SourceType } from '../../src/knowledge/types.js';

/** A page with enough text to be indexed; only the metadata differs between the cases. */
function parsedPage(overrides: Partial<ParsedHtml> = {}): ParsedHtml {
  const content = 'Текст сторінки, достатньо довгий для індексації. '.repeat(3);
  return { title: 'Сторінка', content, links: [], ...overrides };
}

function ctxWith(rules: { pattern: string; type: SourceType }[]): PipelineContext {
  return {
    config: { minContentChars: 20, defaultLanguage: 'uk', hubPages: [] },
    classifier: new UrlClassifier(rules, [], 'page'),
  };
}

function typeOf(parsed: ParsedHtml, path: string, ctx: PipelineContext): string | undefined {
  const item: RawItem = { kind: 'item', origin: `https://example.com${path}`, body: { kind: 'html', page: parsed }, path, url: path };
  const outcome = processItem(item, ctx);
  return outcome.kind === 'document' ? outcome.document.source_type : undefined;
}

describe('source_type from page metadata (step C.4)', () => {
  it('uses the URL rule first, even when the page metadata says something else', () => {
    const ctx = ctxWith([{ pattern: '^/kontakty/', type: 'contact' }]);
    expect(typeOf(parsedPage({ pageType: 'news' }), '/kontakty/', ctx)).toBe('contact');
  });

  it('uses the page metadata when no URL rule matches', () => {
    const ctx = ctxWith([{ pattern: '^/kontakty/', type: 'contact' }]);
    expect(typeOf(parsedPage({ pageType: 'news' }), '/pro-nas/', ctx)).toBe('news');
    expect(typeOf(parsedPage({ pageType: 'faq' }), '/питання/', ctx)).toBe('faq');
  });

  it('falls back to the default type when neither the URL nor the metadata says anything', () => {
    expect(typeOf(parsedPage(), '/pro-nas/', ctxWith([]))).toBe('page');
  });
});
