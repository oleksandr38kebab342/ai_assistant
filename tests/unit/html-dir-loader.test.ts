import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { documentsConfigSchema, type KnowledgeConfig } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { loadHtmlDir } from './support/loaders.js';
import * as parser from '../../src/knowledge/parser.js';

// Passes through to the real parser; a test can make the next call fail.
vi.mock('../../src/knowledge/parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/knowledge/parser.js')>();
  return { ...actual, parseHtml: vi.fn(actual.parseHtml) };
});

const config = {
  defaultLanguage: 'uk',
  minContentChars: 20,
  sources: [],
  html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
  documents: documentsConfigSchema.parse({}),
  exclude: [],
  sourceTypes: [],
  sectionTypes: [],
  hubPages: [],
  defaultSourceType: 'page',
} satisfies KnowledgeConfig;

const page = (title: string) =>
  `<html lang="uk"><head><title>${title}</title></head><body><main><p>${'текст '.repeat(20)}</p></main></body></html>`;

beforeEach(() => {
  vi.mocked(parser.parseHtml).mockClear();
});

describe('html-dir loader', () => {
  // A page that exists but cannot be read must not look deleted, or an update prunes it.
  it('a page that cannot be parsed makes the source incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-'));
    try {
      await writeFile(join(dir, 'broken.html'), page('Зламана'));
      await writeFile(join(dir, 'ok.html'), page('Справна'));
      vi.mocked(parser.parseHtml).mockImplementationOnce(() => {
        throw new Error('boom');
      });

      const result = await loadHtmlDir({ type: 'html-dir', enabled: true, path: dir }, { config, classifier: new UrlClassifier([], [], 'page') });

      expect(result.skipped).toEqual([expect.objectContaining({ source: 'html-dir:broken.html', reason: 'read error: boom' })]);
      expect(result.incomplete).toEqual(['html-dir:broken.html: boom']);
      expect(result.documents.map((d) => d.title)).toEqual(['Справна']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
