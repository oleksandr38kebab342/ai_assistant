import { describe, expect, it } from 'vitest';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import type { ParsedHtml } from '../../src/knowledge/parser.js';
import {
  isHubPage,
  itemOrigin,
  processItem,
  runPipeline,
  type PipelineContext,
  type RawEvent,
  type RawItem,
} from '../../src/knowledge/pipeline.js';
import type { KnowledgeDocument, SourceType } from '../../src/knowledge/types.js';

/** Enough text to pass minContentChars (20) in every test that does not set its own content. */
const LONG = 'Текст сторінки, достатньо довгий для індексації. '.repeat(3);

function pipelineContext(
  config: Partial<PipelineContext['config']> = {},
  rules: { pattern: string; type: SourceType }[] = [],
  excludes: string[] = [],
): PipelineContext {
  return {
    config: { minContentChars: 20, defaultLanguage: 'uk', hubPages: [], ...config },
    classifier: new UrlClassifier(rules, excludes, 'page'),
  };
}

function page(overrides: Partial<ParsedHtml> = {}): ParsedHtml {
  return { title: 'Сторінка', content: LONG, links: [], ...overrides };
}

/** Items get a path by default, so the id is derived from it; a test that needs no path or id clears both. */
function htmlItem(parsed: ParsedHtml, overrides: Partial<RawItem> = {}): RawItem {
  return { kind: 'item', origin: 'https://site.example/page/', path: '/test/', body: { kind: 'html', page: parsed }, url: '', ...overrides };
}

function textItem(overrides: Partial<RawItem> = {}): RawItem {
  return { kind: 'item', origin: 'files:test.md', path: '/test/', body: { kind: 'text', title: 'Тест', content: LONG }, url: '', ...overrides };
}

/** The document an item becomes; a test that expects a skip fails here with the skip reason in the message. */
function documentOf(item: RawItem, ctx: PipelineContext = pipelineContext()): KnowledgeDocument {
  const outcome = processItem(item, ctx);
  if (outcome.kind !== 'document') throw new Error(`expected a document, got a skip: ${outcome.skipped.reason}`);
  return outcome.document;
}

function skipReason(item: RawItem, ctx: PipelineContext = pipelineContext()): string | undefined {
  const outcome = processItem(item, ctx);
  return outcome.kind === 'skipped' ? outcome.skipped.reason : undefined;
}

async function* eventsOf(list: RawEvent[]): AsyncGenerator<RawEvent> {
  yield* list;
}

describe('processItem: exclusion', () => {
  it('skips an excluded item that is also too short, as excluded (exclude runs before minContentChars)', () => {
    const ctx = pipelineContext({}, [], ['^/private/']);
    const item = htmlItem(page({ content: 'коротко' }), { path: '/private/a/' });
    expect(skipReason(item, ctx)).toBe('excluded by config');
  });

  it('reports a short item that is not excluded as too little content', () => {
    const ctx = pipelineContext({}, [], ['^/private/']);
    expect(skipReason(htmlItem(page({ content: 'коротко' }), { path: '/public/a/' }), ctx)).toBe('too little content (7 chars)');
  });
});

describe('processItem: type precedence', () => {
  it('the item sourceType wins over a URL rule on its path', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/kontakty/', type: 'contact' }]);
    expect(documentOf(textItem({ path: '/kontakty/', sourceType: 'news' }), ctx).source_type).toBe('news');
  });

  it('a URL rule on the path wins over the html page pageType', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/kontakty/', type: 'contact' }]);
    expect(documentOf(htmlItem(page({ pageType: 'news' }), { path: '/kontakty/' }), ctx).source_type).toBe('contact');
  });

  it('the html page pageType wins over the type of the linking page', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/fakultet/', type: 'course' }]);
    expect(documentOf(htmlItem(page({ pageType: 'news' }), { path: '/files/x/', linkedFrom: '/fakultet/' }), ctx).source_type).toBe('news');
  });

  it('a file inherits the type of the page that links it', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/fakultet/', type: 'course' }]);
    expect(documentOf(textItem({ path: '/files/plan.pdf', linkedFrom: '/fakultet/' }), ctx).source_type).toBe('course');
  });

  it('a URL rule on the item path wins over the type of the linking page', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/kontakty/', type: 'contact' }, { pattern: '^/fakultet/', type: 'course' }]);
    expect(documentOf(textItem({ path: '/kontakty/', linkedFrom: '/fakultet/' }), ctx).source_type).toBe('contact');
  });

  it('a file linked from a "teacher" page does not inherit that type; it gets the default', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/kadry/', type: 'teacher' }]);
    expect(documentOf(textItem({ path: '/files/plan.pdf', linkedFrom: '/kadry/' }), ctx).source_type).toBe('page');
  });

  it('a file linked from a "contact" page does not inherit that type; it gets the default', () => {
    const ctx = pipelineContext({}, [{ pattern: '^/kontakty/', type: 'contact' }]);
    expect(documentOf(textItem({ path: '/files/plan.pdf', linkedFrom: '/kontakty/' }), ctx).source_type).toBe('page');
  });

  it('falls back to the classifier default when nothing else says anything', () => {
    expect(documentOf(textItem({ path: '/pro-nas/' })).source_type).toBe('page');
  });
});

describe('processItem: document_id', () => {
  it('an explicit documentId wins over the path', () => {
    expect(documentOf(textItem({ path: '/a/b/', documentId: 'explicit-id' })).document_id).toBe('explicit-id');
  });

  it('otherwise the id is documentIdFromPath of the path', () => {
    expect(documentOf(textItem({ path: '/a/b/' })).document_id).toBe('a/b');
    expect(documentOf(textItem({ path: '/' })).document_id).toBe('home');
  });

  it('an item with neither a path nor a documentId throws', () => {
    expect(() => processItem(textItem({ path: undefined, documentId: undefined }), pipelineContext())).toThrow(/needs a documentId/);
  });
});

describe('processItem: minContentChars', () => {
  it('skips a text body below the minimum, with the length it had', () => {
    const item = textItem({ body: { kind: 'text', title: 'Т', content: 'коротко' } });
    expect(skipReason(item)).toBe('too little content (7 chars)');
  });

  it('skips an html body below the minimum, with the length it had', () => {
    expect(skipReason(htmlItem(page({ content: 'коротко' })))).toBe('too little content (7 chars)');
  });

  it('keeps a record body of 3 characters, because records are kept at any length', () => {
    const item: RawItem = {
      kind: 'item',
      origin: 'manual:records/a.json',
      body: { kind: 'record', title: 'Ціна', content: 'abc' },
      url: '',
      documentId: 'manual/a',
    };
    expect(documentOf(item).content).toBe('abc');
  });

  it('explains a PDF without a text layer as a scan', () => {
    const item = textItem({ body: { kind: 'text', title: 'Скан', content: '  ', pdf: { textPages: 0 } } });
    expect(skipReason(item)).toBe('PDF has no text layer (scanned?)');
  });

  it('explains a PDF with a text layer but too little text as too little text', () => {
    const item = textItem({ body: { kind: 'text', title: 'Мало', content: 'мало', pdf: { textPages: 2 } } });
    expect(skipReason(item)).toBe('too little text in PDF');
  });

  it('measures the length after normalization, so trailing padding does not count', () => {
    const item = textItem({ body: { kind: 'text', title: 'Т', content: 'abcdefghijklmnopqrs' + ' '.repeat(30) } });
    expect(skipReason(item)).toBe('too little content (19 chars)');
  });
});

describe('processItem: normalization', () => {
  it('normalizes CRLF, the U+02BC apostrophe between letters and removes U+200B', () => {
    const item = textItem({ body: { kind: 'text', title: 'Т', content: 'Компʼютер\r\nУкраїнська​мова, достатньо довга.' } });
    expect(documentOf(item).content).toBe("Комп'ютер\nУкраїнськамова, достатньо довга.");
  });

  it('collapses whitespace in the title', () => {
    const item = textItem({ body: { kind: 'text', title: '  Вступ \n   2026  ', content: LONG } });
    expect(documentOf(item).title).toBe('Вступ 2026');
  });

  it('falls back to the path when the title is empty', () => {
    expect(documentOf(htmlItem(page({ title: '' }), { path: '/pro-nas/' })).title).toBe('/pro-nas/');
  });
});

describe('processItem: hub tag', () => {
  it('tags an html page whose content is mostly link text', () => {
    const parsed = page({
      content: 'Кафедра права\nКафедра економіки',
      links: [
        { href: '/pravo/', text: 'Кафедра права' },
        { href: '/ekon/', text: 'Кафедра економіки' },
      ],
    });
    expect(documentOf(htmlItem(parsed, { path: '/kafedry/' })).tags).toEqual(['hub']);
  });

  it('adds the hub tag to the item tags when its path matches config.hubPages', () => {
    const ctx = pipelineContext({ hubPages: ['^/hub/'] });
    expect(documentOf(textItem({ path: '/hub/x/', tags: ['pdf'] }), ctx).tags).toEqual(['pdf', 'hub']);
  });

  it('adds no tags key at all when the page is not a hub', () => {
    const doc = documentOf(textItem({ path: '/pro-nas/' }));
    expect(doc).not.toHaveProperty('tags');
  });
});

describe('processItem: language', () => {
  it('the item language wins over the page language', () => {
    expect(documentOf(htmlItem(page({ language: 'ru' }), { path: '/a/', language: 'en' })).language).toBe('en');
  });

  it('the page language wins over the default', () => {
    expect(documentOf(htmlItem(page({ language: 'ru' }), { path: '/a/' })).language).toBe('ru');
  });

  it('falls back to the default language', () => {
    expect(documentOf(textItem({ path: '/a/' })).language).toBe('uk');
  });
});

describe('processItem: category', () => {
  it('the item category wins over the path', () => {
    expect(documentOf(textItem({ path: '/novyny/x/', category: 'custom' })).category).toBe('custom');
  });

  it('a linked file takes the category of the linking page, not its own path', () => {
    expect(documentOf(textItem({ path: '/files/plan.pdf', linkedFrom: '/fakultet/pro-nas/' })).category).toBe('fakultet');
  });

  it('otherwise the category is the first segment of the path', () => {
    expect(documentOf(textItem({ path: '/novyny/2026/x/' })).category).toBe('novyny');
  });

  it('is undefined for an item without a path', () => {
    const record: RawItem = {
      kind: 'item',
      origin: 'manual:records/a.json',
      body: { kind: 'record', title: 'Ціна', content: LONG },
      url: '',
      documentId: 'manual/a',
    };
    expect(documentOf(record).category).toBeUndefined();
  });
});

describe('processItem: ownSection', () => {
  const content = '# Ціни\n\n## Факультет права\nрядок 1\n\n## Факультет економіки\nрядок 2';

  it('keeps only the own section of a price table', () => {
    const item = textItem({ sourceType: 'price', body: { kind: 'text', title: 'Ціни', content }, ownSection: /економіки/ });
    expect(documentOf(item).content).toBe('# Ціни\n\n## Факультет економіки\nрядок 2');
  });

  it('keeps the whole content when the item is not a price table', () => {
    const item = textItem({ sourceType: 'page', body: { kind: 'text', title: 'Ціни', content }, ownSection: /економіки/ });
    expect(documentOf(item).content).toContain('рядок 1');
  });
});

describe('isHubPage', () => {
  it('is not a hub when there is no content', () => {
    expect(isHubPage({ content: '', links: [] })).toBe(false);
  });
});

describe('itemOrigin', () => {
  it('names an item as "<scheme>:<where>"', () => {
    expect(itemOrigin('files', 'faq.json[1]')).toBe('files:faq.json[1]');
    expect(itemOrigin('sql', 'products')).toBe('sql:products');
  });
});

describe('runPipeline', () => {
  const ctx = pipelineContext();

  it('turns a failed event into a read error skip and an incomplete entry', async () => {
    const result = await runPipeline(eventsOf([{ kind: 'failed', origin: 'files:broken.json', error: 'X' }]), ctx);
    expect(result.skipped).toEqual([{ source: 'files:broken.json', reason: 'read error: X' }]);
    expect(result.incomplete).toEqual(['files:broken.json: X']);
    expect(result.documents).toEqual([]);
  });

  it('passes skip, warning and incomplete events through as they are', async () => {
    const result = await runPipeline(
      eventsOf([
        { kind: 'skip', origin: 'sql:products', reason: 'row has no primary key or text' },
        { kind: 'warning', message: 'w' },
        { kind: 'incomplete', reason: 'sql: products: failed' },
      ]),
      ctx,
    );
    expect(result.skipped).toEqual([{ source: 'sql:products', reason: 'row has no primary key or text' }]);
    expect(result.warnings).toEqual(['w']);
    expect(result.incomplete).toEqual(['sql: products: failed']);
    expect(result.documents).toEqual([]);
  });

  it('keeps the documents in event order, with skips in between', async () => {
    const result = await runPipeline(
      eventsOf([
        textItem({ documentId: 'a' }),
        { kind: 'skip', origin: 'x:skip', reason: 'skipped' },
        textItem({ documentId: 'b' }),
        textItem({ documentId: 'c' }),
      ]),
      ctx,
    );
    expect(result.documents.map((d) => d.document_id)).toEqual(['a', 'b', 'c']);
    expect(result.skipped).toEqual([{ source: 'x:skip', reason: 'skipped' }]);
  });

  it('records an item that is too short as skipped with its own origin', async () => {
    const result = await runPipeline(eventsOf([textItem({ origin: 'files:short.md', path: '/a/', body: { kind: 'text', title: 'Т', content: 'к' } })]), ctx);
    expect(result.skipped).toEqual([{ source: 'files:short.md', reason: 'too little content (1 chars)' }]);
  });
});
