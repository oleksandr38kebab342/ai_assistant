import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentsConfigSchema, type KnowledgeConfig } from '../../src/config/knowledge.js';
import { outboundDefaults } from '../../src/http/outbound.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { LinkedDocuments } from '../../src/knowledge/loaders/linked-documents.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';

vi.mock('../../src/knowledge/pdf.js', () => ({
  extractPdfText: vi.fn(async () => ({
    title: 'Положення',
    content: 'Положення про порядок роботи кафедри, достатньо тексту для індексації.',
    pages: 1,
    textPages: 1,
  })),
}));

const realOutbound = outboundSnapshot();
beforeEach(() => {
  outboundDefaults.resolve = publicResolve;
});
afterEach(() => {
  Object.assign(outboundDefaults, realOutbound);
});

function contextFor(cacheDir: string) {
  const config = {
    defaultLanguage: 'uk',
    minContentChars: 20,
    sources: [],
    html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
    documents: documentsConfigSchema.parse({ cacheDir, delayMs: 0 }),
    exclude: [],
    sourceTypes: [],
    sectionTypes: [],
    hubPages: [],
    defaultSourceType: 'page',
  } satisfies KnowledgeConfig;
  return { config, classifier: new UrlClassifier([], [], 'page') };
}

describe('linked PDF cache', () => {
  // A cache metadata file cut short (a crash while writing) used to throw outside the error handler,
  // so the PDF failed on every run and the cache never healed.
  it('a damaged cache file is treated as no cache: the PDF is downloaded again', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'pdf-cache-'));
    try {
      const url = 'https://site.test/files/polozhennia.pdf';
      const key = createHash('sha1').update(url).digest('hex');
      await writeFile(join(cacheDir, `${key}.pdf`), '%PDF-1.4 old copy');
      await writeFile(join(cacheDir, `${key}.json`), '{"url": "https://site.test/files/polo');

      const fetched: string[] = [];
      outboundDefaults.transport = async (input: string) => {
        fetched.push(input);
        return new Response('%PDF-1.4 new copy', { status: 200 });
      };

      const ctx = contextFor(cacheDir);
      const linked = new LinkedDocuments(ctx.config.documents, ctx);
      linked.add('/files/polozhennia.pdf', 'Положення', 'https://site.test/novyny/', '/novyny/');
      const result = await linked.load();

      expect(result.skipped).toEqual([]);
      expect(result.incomplete).toEqual([]);
      expect(result.documents).toHaveLength(1);
      expect(fetched).toEqual([url]);
      expect(JSON.parse(await readFile(join(cacheDir, `${key}.json`), 'utf8'))).toMatchObject({ url });
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
