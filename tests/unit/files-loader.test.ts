import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documentsConfigSchema, type KnowledgeConfig } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { loadFiles } from './support/loaders.js';
import type { LoadResult } from '../../src/knowledge/types.js';

describe('files loader', () => {
  let dir: string;
  let result: LoadResult;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'knowledge-'));
    await writeFile(
      join(dir, 'b2.md'),
      '---\nurl: /courses/b2/\ntags: english, adults\n---\n# Англійська B2\n\nКурс для дорослих, заняття двічі на тиждень.\n',
    );
    await writeFile(
      join(dir, 'faq.json'),
      JSON.stringify([
        { document_id: 'faq-online', title: 'Чи є онлайн?', content: 'Так, усі курси доступні онлайн через Zoom.', source_type: 'faq' },
        { title: 'Без контенту' },
      ]),
    );
    await writeFile(join(dir, 'pravyla_vnutrishni.txt'), 'Правила: приходити вчасно, попереджати про пропуски заздалегідь.');

    const config = {
      defaultLanguage: 'uk',
      minContentChars: 20,
      sources: [],
      html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
      documents: documentsConfigSchema.parse({}),
      exclude: [],
      sourceTypes: [{ pattern: '^/courses/', type: 'course' }],
      sectionTypes: [],
      hubPages: [],
      defaultSourceType: 'page',
    } satisfies KnowledgeConfig;
    const classifier = new UrlClassifier(config.sourceTypes, config.exclude, config.defaultSourceType);
    result = await loadFiles({ type: 'files', enabled: true, path: dir }, { config, classifier });
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('reads Markdown with front matter and a title heading', () => {
    const doc = result.documents.find((d) => d.url === '/courses/b2/');
    expect(doc).toMatchObject({
      document_id: 'courses/b2',
      title: 'Англійська B2',
      source_type: 'course',
      language: 'uk',
      tags: ['english', 'adults'],
      content: 'Курс для дорослих, заняття двічі на тиждень.',
    });
  });

  it('reads JSON documents in the unified format and skips invalid ones', () => {
    expect(result.documents.find((d) => d.document_id === 'faq-online')).toMatchObject({ source_type: 'faq', url: '' });
    expect(result.skipped).toEqual([expect.objectContaining({ source: 'files:faq.json[1]' })]);
  });

  it('reads plain text with a title from the file name', () => {
    expect(result.documents.find((d) => d.document_id === 'pravyla_vnutrishni')).toMatchObject({
      title: 'pravyla vnutrishni',
      source_type: 'page',
    });
  });
});
