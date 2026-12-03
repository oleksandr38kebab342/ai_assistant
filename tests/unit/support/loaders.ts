import type { SourceConfig } from '../../../src/config/knowledge.js';
import type { SecretReader } from '../../../src/config/secrets.js';
import type { LoaderContext } from '../../../src/knowledge/loaders/common.js';
import { crawlerItems } from '../../../src/knowledge/loaders/crawler.js';
import { fileItems } from '../../../src/knowledge/loaders/files.js';
import { htmlDirItems } from '../../../src/knowledge/loaders/html-dir.js';
import { jsonApiItems } from '../../../src/knowledge/loaders/json-api.js';
import { manualItems } from '../../../src/knowledge/loaders/manual.js';
import { runPipeline } from '../../../src/knowledge/pipeline.js';
import type { LoadResult } from '../../../src/knowledge/types.js';

/** One source through the production loader and pipeline, without the merging loadDocuments adds. */
type SourceOf<T extends SourceConfig['type']> = Extract<SourceConfig, { type: T }>;

/** One crawl of one start URL. */
export function crawlSite(source: SourceOf<'crawler'> & { startUrl: string }, ctx: LoaderContext): Promise<LoadResult> {
  return runPipeline(crawlerItems({ ...source, startUrls: [] }, ctx), ctx);
}

export function loadFiles(source: SourceOf<'files'>, ctx: LoaderContext): Promise<LoadResult> {
  return runPipeline(fileItems(source, ctx), ctx);
}

export function loadHtmlDir(source: SourceOf<'html-dir'>, ctx: LoaderContext): Promise<LoadResult> {
  return runPipeline(htmlDirItems(source, ctx), ctx);
}

export function loadManual(manualDir: string, ctx: LoaderContext): Promise<LoadResult> {
  return runPipeline(manualItems(manualDir, ctx), ctx);
}

export function loadJsonApiSource(source: SourceOf<'json-api'>, ctx: LoaderContext, secrets: SecretReader): Promise<LoadResult> {
  return runPipeline(jsonApiItems(source, { ...ctx, secrets }), ctx);
}
