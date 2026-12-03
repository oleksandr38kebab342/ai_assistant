import type { IndexingConfig, SourceConfig } from '../../config/knowledge.js';
import type { SecretReader } from '../../config/secrets.js';
import { UrlClassifier } from '../classifier.js';
import { emptyResult, runPipeline, type Loader, type RawEvent } from '../pipeline.js';
import type { LoadResult } from '../types.js';
import type { LoaderContext } from './common.js';
import { crawlerItems } from './crawler.js';
import { fileItems } from './files.js';
import { htmlDirItems } from './html-dir.js';
import { jsonApiItems } from './json-api.js';
import { LinkedDocuments } from './linked-documents.js';
import { manualItems } from './manual.js';
import { sqlItems } from './sql.js';
import { scanUntrustedText } from '../../security/content.js';
import { QuarantineStore, scannedText } from '../../security/quarantine.js';

type SourceOf<T extends SourceConfig['type']> = Extract<SourceConfig, { type: T }>;

/** The loader of every source type. A new source type is one entry here and one loader module. */
const LOADERS: { [T in SourceConfig['type']]: Loader<SourceOf<T>, LoaderContext> } = {
  'html-dir': htmlDirItems,
  crawler: crawlerItems,
  files: fileItems,
  'json-api': jsonApiItems,
  sql: sqlItems,
};

function sourceItems(source: SourceConfig, ctx: LoaderContext): AsyncIterable<RawEvent> {
  return (LOADERS[source.type] as Loader<SourceConfig, LoaderContext>)(source, ctx);
}

interface LoadOptions {
  /**
   * Index path. Suspicious documents are written here for review in the admin panel, and documents
   * the admin has approved are let through. The caller passes the store so every entry point uses
   * the one directory the panel reads: building it from the knowledge config here would send the
   * wizard's findings to a directory the panel never looks in.
   * Left out, suspicious documents are only reported as skipped and never reach the review queue.
   */
  quarantine?: QuarantineStore;
  /**
   * Preview path. Honors the approvals of the given store, so preview lists the same documents an
   * index would hold, but writes nothing to the review queue. The PDF text cache (linked-documents.ts)
   * is still written, so a load is not free of side effects. Ignored when `quarantine` is set.
   * With neither option nothing is approved, so suspicious documents are rejected: the strictest view.
   */
  approvals?: QuarantineStore;
  /**
   * Reads the secrets that `env:` connection strings name. The loaders do not read process.env; the caller
   * says where a secret comes from. Left out, every `env:` connection is reported as not set.
   */
  secrets?: SecretReader;
}

/**
 * Loads documents from every enabled source (then the PDFs linked from their pages, then the admin's
 * manual knowledge) into the unified format. Every source goes through the same pipeline
 * (../pipeline.ts); here its results are merged, scanned for injected instructions and deduplicated:
 * the first document with an id wins, so sources are read in the configured order.
 */
export async function loadDocuments(config: IndexingConfig, options: LoadOptions = {}): Promise<LoadResult> {
  const ctx: LoaderContext = {
    config,
    classifier: new UrlClassifier(config.sourceTypes, config.exclude, config.defaultSourceType),
    secrets: options.secrets,
  };
  ctx.documents = new LinkedDocuments(config.documents, ctx);

  const total = emptyResult();
  const seen = new Set<string>();
  const quarantine = options.quarantine;
  const approvals = options.quarantine ?? options.approvals;
  const merge = (result: LoadResult) => {
    total.skipped.push(...result.skipped);
    total.warnings.push(...result.warnings);
    total.incomplete.push(...result.incomplete);
    for (const doc of result.documents) {
      const security = scanUntrustedText(scannedText(doc));
      // An approved text is let through here, not quarantined again. Approval covers this exact text only.
      if (security.suspicious && !approvals?.isApproved(doc)) {
        // Kept for review in the admin panel's quarantine queue, not only reported as skipped.
        quarantine?.add(doc, security.reasons);
        total.skipped.push({ source: doc.url || doc.document_id, reason: `security: ${security.reasons.join(', ')}` });
        continue;
      }
      if (seen.has(doc.document_id)) {
        total.skipped.push({ source: doc.url || doc.document_id, reason: `duplicate document_id "${doc.document_id}"` });
        continue;
      }
      seen.add(doc.document_id);
      total.documents.push(doc);
    }
  };

  for (const source of config.sources) {
    if (source.enabled) merge(await runPipeline(sourceItems(source, ctx), ctx));
  }
  // The linked PDFs are known only once every page has been read.
  merge(await runPipeline(ctx.documents.items(), ctx));
  // Admin-curated records and uploads, if any.
  if (config.manualDir) merge(await runPipeline(manualItems(config.manualDir, ctx), ctx));
  return total;
}
