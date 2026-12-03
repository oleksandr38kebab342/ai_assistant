import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SourceConfig } from '../../config/knowledge.js';
import { decodeHtml } from '../charset.js';
import { toSitePath } from '../classifier.js';
import { parseHtml } from '../parser.js';
import { itemOrigin, type RawEvent, type RawItem } from '../pipeline.js';
import { collectDocumentLinks, listFiles, missingDirectory, type LoaderContext } from './common.js';

type HtmlDirSource = Extract<SourceConfig, { type: 'html-dir' }>;

/** Site-relative path of a local HTML file: canonical link first, then the file path itself. */
function pagePath(canonicalUrl: string | undefined, relativeFile: string, baseUrl: string | undefined): string {
  if (canonicalUrl) {
    try {
      const canonical = new URL(canonicalUrl, baseUrl);
      if (!baseUrl || canonical.host === new URL(baseUrl).host) return toSitePath(canonical.href);
    } catch {
      // A malformed canonical URL is ignored.
    }
  }
  return toSitePath(`/${relativeFile}`);
}

/** A directory with HTML files, e.g. a static mirror of the site. Yields what it read. */
export async function* htmlDirItems(source: HtmlDirSource, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const files = await listFiles(source.path, (name) => /\.html?$/i.test(name), { hidden: true });
  if (!files) {
    yield* missingDirectory('html-dir', source.path);
    return;
  }
  const root = resolve(source.path);

  // Linked PDFs can only be resolved to real URLs when the site address is known.
  const siteRoot = source.baseUrl ? new URL('/', source.baseUrl) : undefined;
  if (siteRoot) ctx.documents?.addLocalRoot(siteRoot.host, root);
  else if (ctx.documents) yield { kind: 'warning', message: `html-dir ${root}: set "baseUrl" to index linked PDF files` };

  for (const { file, rel } of files) {
    const origin = itemOrigin('html-dir', rel);
    // Set inside the try, yielded after it: a yield never sits in a block that catches this file's errors.
    let event: RawEvent;
    try {
      // Read as bytes: a mirror of a legacy site stores windows-1251 files, and utf8 would garble them.
      const parsed = parseHtml(decodeHtml(await readFile(file)), ctx.config.html);
      const path = pagePath(parsed.canonicalUrl, rel, source.baseUrl);
      // Links in a mirror are relative to the file location, not to the canonical URL.
      if (siteRoot) collectDocumentLinks(parsed, new URL(rel, siteRoot).href, path, ctx);
      const item: RawItem = { kind: 'item', origin, body: { kind: 'html', page: parsed }, path, url: path };
      event = item;
    } catch (e) {
      // The file is present but its content is missing from this run: it must not be pruned as deleted.
      event = { kind: 'failed', origin, error: (e as Error).message };
    }
    yield event;
  }
}
