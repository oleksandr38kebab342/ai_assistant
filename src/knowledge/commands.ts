import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DEFAULT_QDRANT_COLLECTION, type Env } from '../config/env.js';
import type { IndexingConfig, KnowledgeConfig } from '../config/knowledge.js';
import { indexingConfig, type StorageConfig } from '../config/resolve.js';
import type { SecretReader } from '../config/secrets.js';
import { Embedder, type EmbedderOptions } from '../rag/embedding.js';
import { assertQdrantReachable, createQdrantClient } from '../qdrant/client.js';
import { aliasTarget, configuredCollection, dropCollection, resolveCollection } from '../qdrant/collection.js';
import { KnowledgeRepository } from '../qdrant/repository.js';
import { createReranker, createRetriever } from '../rag/factory.js';
import { QuarantineStore } from '../security/quarantine.js';
import { documentIdFromPath, toSitePath } from './classifier.js';
import { describeContractDrift, indexContract } from './index-contract.js';
import { collectStats, DocumentChunker, KnowledgeIndexer, type IndexStats } from './indexer.js';
import { loadDocuments } from './loaders/index.js';
import { SOURCE_TYPES, type LoadResult } from './types.js';

const USAGE = `Usage: npm run knowledge:<command> [-- options]

  index [--force]             full re-index: rebuild the collection from all sources
  update [--force]            incremental: index new/changed documents, remove deleted ones
                              --force prunes documents even when a source loaded incompletely
  delete --id <document_id>   remove one document (or --url <path|url>, or --all --yes)
  stats                       collection statistics
  search "<question>"         semantic search test [--limit N] [--type news,contact] [--lang uk]
  preview                     parse + chunk without indexing [--out file.json] [--id <document_id>]`;

const DEFAULT_PREVIEW_OUT = '.cache/knowledge-preview.json';

/** Options as parseArgs returns them for the knowledge commands. */
interface KnowledgeCommandValues {
  id?: string;
  url?: string;
  all?: boolean;
  yes?: boolean;
  limit?: string;
  type?: string;
  lang?: string;
  out?: string;
  force?: boolean;
}

/**
 * Everything a knowledge command reads from outside. The thin entry point (cli.ts) fills this from the
 * environment once; the commands never read env, files for config, or the process themselves.
 */
export interface KnowledgeCommandDeps {
  log: (message?: string) => void;
  /** The same storage slice the server reads: the admin's manual records and the review queue. */
  storage: StorageConfig;
  /**
   * Reads knowledge.config.json, or returns undefined when there is none yet. index, update and preview
   * need it; stats reads its section types and tolerates a broken file; search and delete do not call it.
   */
  knowledge: () => KnowledgeConfig | undefined;
  /** The site pack's locale, undefined when there is no site config. It sets the default document language. */
  siteLocale?: () => string | undefined;
  /** Reads the secrets that `env:` connection strings name. */
  secrets: SecretReader;
  qdrant: { url: string; apiKey?: string; timeoutMs: number; collection: string };
  chunking: { size: number; overlap: number };
  embedding: EmbedderOptions;
  /**
   * Used by `search` only. rag/factory.ts still takes the whole Env (its retrieval settings are not a
   * slice yet), so the entry point passes the same validated object the server uses.
   */
  retrieval: Env;
  /** Loads the embedding model. Tests pass a stand-in; the default loads the real model. */
  loadEmbedder?: (options: EmbedderOptions) => Promise<Embedder>;
}

function printLoad(log: (message?: string) => void, result: LoadResult): void {
  for (const warning of result.warnings) log(`warning: ${warning}`);
  const reasons = new Map<string, number>();
  for (const s of result.skipped) {
    const key = s.reason.replace(/\(\d+ chars\)/, '(<min chars)');
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  const pdfs = result.documents.filter((d) => d.tags?.includes('pdf')).length;
  log(`Loaded documents: ${result.documents.length}${pdfs ? ` (PDF: ${pdfs})` : ''}`);
  if (result.incomplete.length) {
    log(`Sources not read in full: ${result.incomplete.length} (documents missing from them will not be pruned)`);
    for (const reason of result.incomplete) log(`  ${reason}`);
  }
  if (result.skipped.length) {
    log(`Skipped sources: ${result.skipped.length}`);
    for (const [reason, count] of reasons) log(`  ${count} × ${reason}`);
  }
}

function printIndexStats(log: (message?: string) => void, stats: IndexStats, mode: 'index' | 'update'): void {
  log();
  if (mode === 'update') {
    log(`Documents: ${stats.documents} (new: ${stats.created}, changed: ${stats.changed}, unchanged: ${stats.unchanged}, deleted: ${stats.deleted})`);
  } else {
    log(`Documents: ${stats.documents}`);
  }
  log(`Chunks: ${stats.chunks}`);
  log(`Embedded: ${stats.embedded}`);
  log(`Indexed: ${stats.indexed}`);
  log(`Errors: ${stats.errors}`);
  if (stats.deletionsSkipped) log(`Deletions skipped: ${stats.deletionsSkipped} (re-run with --force to prune anyway)`);
  for (const f of stats.failures) log(`  ${f.documentId}: ${f.error}`);
  log(`Time: ${(stats.durationMs / 1000).toFixed(1)}s`);
}

/** The knowledge config as the loaders must see it: plus the resolved manualDir, the folder the admin panel writes to. */
function requireKnowledge(deps: KnowledgeCommandDeps): IndexingConfig {
  const knowledge = deps.knowledge();
  if (!knowledge) {
    throw new Error('knowledge.config.json was not found (KNOWLEDGE_CONFIG). Create it with "npm run site:init" or "npm run site:import".');
  }
  return indexingConfig(knowledge, deps.storage, deps.siteLocale?.());
}

async function openEmbedder(deps: KnowledgeCommandDeps): Promise<Embedder> {
  const started = Date.now();
  deps.log(`Loading embedding model ${deps.embedding.model} (${deps.embedding.dtype})…`);
  const embedder = await (deps.loadEmbedder ?? ((options) => Embedder.create(options)))(deps.embedding);
  deps.log(`  dimension ${embedder.dimension}, max ${embedder.maxTokens} tokens, ${Date.now() - started} ms`);
  return embedder;
}

async function connect(deps: KnowledgeCommandDeps) {
  const client = createQdrantClient({ url: deps.qdrant.url, apiKey: deps.qdrant.apiKey, timeoutMs: deps.qdrant.timeoutMs });
  await assertQdrantReachable(client, deps.qdrant.url);
  // As in the server: an index under the legacy default name is used when nothing names the collection.
  // Every later step of the command reads deps.qdrant.collection, so it is settled here, once.
  const chosen = await configuredCollection(client, deps.qdrant.collection, DEFAULT_QDRANT_COLLECTION);
  if (chosen.legacy) {
    deps.log(`Using the legacy collection "${chosen.name}": set QDRANT_COLLECTION=${chosen.name} in .env to make it explicit.`);
    deps.qdrant = { ...deps.qdrant, collection: chosen.name };
  }
  return { client, repository: new KnowledgeRepository(client, deps.qdrant.collection) };
}

async function requireCollection(deps: KnowledgeCommandDeps, client: Awaited<ReturnType<typeof connect>>['client']): Promise<void> {
  if (!(await resolveCollection(client, deps.qdrant.collection))) {
    throw new Error(`Collection "${deps.qdrant.collection}" does not exist yet. Run "npm run knowledge:index" first.`);
  }
}

async function runIndex(deps: KnowledgeCommandDeps, mode: 'index' | 'update', force = false): Promise<void> {
  const config = requireKnowledge(deps);
  const { client, repository } = await connect(deps);
  deps.log('Loading sources…');
  // The admin panel reads its review queue from the quarantine directory, so the loader writes there too.
  const loaded = await loadDocuments(config, { quarantine: new QuarantineStore(deps.storage.quarantineDir), secrets: deps.secrets });
  printLoad(deps.log, loaded);
  // A full re-index drops the collection, so an incompletely loaded source would lose its
  // documents outright; "update" can at least keep them.
  if (loaded.incomplete.length && mode === 'index' && !force) {
    throw new Error(
      'Rebuilding would drop the documents of these sources, which were not read in full:\n' +
        loaded.incomplete.map((reason) => `  - ${reason}`).join('\n') +
        '\nFix them and run "knowledge:update", or re-run "knowledge:index" with --force.',
    );
  }
  const embedder = await openEmbedder(deps);
  const indexer = new KnowledgeIndexer({
    client,
    repository,
    embedder,
    chunkSize: deps.chunking.size,
    chunkOverlap: deps.chunking.overlap,
    sectionTypes: config.sectionTypes,
    log: deps.log,
  });
  deps.log(mode === 'index' ? `Rebuilding collection "${deps.qdrant.collection}"…` : `Updating collection "${deps.qdrant.collection}"…`);
  const stats =
    mode === 'index'
      ? await indexer.indexAll(loaded.documents)
      : await indexer.update(loaded.documents, { allowDeletions: force || loaded.incomplete.length === 0 });
  printIndexStats(deps.log, stats, mode);
  // A skipped prune needs a human to look at the source, so the exit code reflects it.
  if (stats.errors || stats.deletionsSkipped) process.exitCode = 1;
}

async function runDelete(deps: KnowledgeCommandDeps, values: KnowledgeCommandValues): Promise<void> {
  const { client, repository } = await connect(deps);
  if (values.all) {
    if (!values.yes) throw new Error('Deleting the whole collection requires --yes.');
    const removed = await dropCollection(client, deps.qdrant.collection);
    deps.log(removed.length ? `Deleted: ${removed.join(', ')}` : `Nothing to delete for "${deps.qdrant.collection}".`);
    return;
  }
  const documentId = values.id ?? (values.url ? documentIdFromPath(toSitePath(values.url)) : undefined);
  if (!documentId) throw new Error('Specify --id <document_id>, --url <path|url> or --all --yes.');
  await requireCollection(deps, client);
  const removed = await repository.deleteDocument(documentId);
  if (!removed) {
    deps.log(`Document "${documentId}" is not in the index.`);
    process.exitCode = 1;
    return;
  }
  deps.log(`Deleted document "${documentId}": ${removed} chunks.`);
  deps.log('Note: "knowledge:update" re-adds it while the page is still present in the sources.');
}

async function runStats(deps: KnowledgeCommandDeps): Promise<void> {
  const { client, repository } = await connect(deps);
  await requireCollection(deps, client);
  const s = await collectStats(client, repository);
  const target = await aliasTarget(client, deps.qdrant.collection);
  const sorted = (record: Record<string, number>) => Object.entries(record).sort((a, b) => b[1] - a[1]);
  const log = deps.log;
  log(`Collection: ${s.collection}${target ? ` -> ${target}` : ' (no alias; rebuild to enable swap-in-place)'}`);
  log(`Documents: ${s.documents}`);
  log(`Chunks: ${s.chunks}`);
  log(`Vectors: ${s.vectors}`);
  log('Languages:');
  for (const [lang, n] of sorted(s.languages)) log(`  ${lang}: ${n}`);
  log('Source types:');
  for (const [type, n] of sorted(s.sourceTypes)) log(`  ${type}: ${n}`);
  if (s.lastIndexedAt) log(`Last indexed: ${s.lastIndexedAt}`);
  await printContractDrift(deps, repository);
}

/**
 * Chunks stored under another index contract than this code's. Section types come from the knowledge
 * file; without a readable one only the search part (embedding model, precision, tokenizer) is
 * compared, so stats keeps working on a broken knowledge file.
 */
async function printContractDrift(deps: KnowledgeCommandDeps, repository: KnowledgeRepository): Promise<void> {
  let knowledge: KnowledgeConfig | undefined;
  try {
    knowledge = deps.knowledge();
  } catch {
    knowledge = undefined;
  }
  const sectionTypes = knowledge?.sectionTypes;
  const contract = indexContract({
    embedding: deps.embedding,
    chunkSize: deps.chunking.size,
    chunkOverlap: deps.chunking.overlap,
    sectionTypes,
  });
  const checked = knowledge !== undefined;
  deps.log(`Index contract: search ${contract.search}, build ${checked ? contract.build : 'not checked (no knowledge config)'}`);
  const counts = await repository.contractCounts(contract);
  const compared = checked ? counts : { ...counts, otherBuild: counts.otherSearch };
  for (const warning of describeContractDrift(deps.qdrant.collection, compared)) deps.log(`warning: ${warning}`);
}

async function runSearch(
  deps: KnowledgeCommandDeps,
  query: string | undefined,
  values: Pick<KnowledgeCommandValues, 'limit' | 'type' | 'lang'>,
): Promise<void> {
  if (!query) throw new Error('Usage: npm run knowledge:search -- "<question>" [--limit N] [--type news] [--lang uk]');
  const { client, repository } = await connect(deps);
  await requireCollection(deps, client);
  const types = values.type?.split(',').map((t) => t.trim()).filter(Boolean);
  const unknown = types?.filter((t) => !(SOURCE_TYPES as readonly string[]).includes(t));
  if (unknown?.length) throw new Error(`Unknown source type(s): ${unknown.join(', ')}. Allowed: ${SOURCE_TYPES.join(', ')}`);

  const embedder = await openEmbedder(deps);
  const retrieval = deps.retrieval;
  const retriever = createRetriever({ ...retrieval, TOP_K: Number(values.limit ?? retrieval.TOP_K) }, embedder, repository, await createReranker(retrieval, deps.log));
  const started = Date.now();
  const { chunks } = await retriever.retrieve([query], { filter: { sourceTypes: types, language: values.lang } });
  deps.log(`\n"${query}" — ${chunks.length} results in ${Date.now() - started} ms (${retrieval.RETRIEVAL_MODE})\n`);
  chunks.forEach((chunk, i) => {
    const snippet = chunk.text.replace(/\s+/g, ' ').slice(0, 220);
    const dense = chunk.dense === undefined ? '-' : chunk.dense.toFixed(3);
    const lex = chunk.lexical === undefined ? '-' : chunk.lexical.toFixed(2);
    deps.log(`${i + 1}. dense ${dense} lex ${lex}  ${chunk.title}  [${chunk.sourceType}]  ${chunk.source}  #${chunk.chunkIndex + 1}`);
    deps.log(`   ${snippet}${chunk.text.length > 220 ? '…' : ''}\n`);
  });
}

/**
 * Parses and chunks the sources without indexing. It honors the admin's approvals, so it lists what an
 * index would hold, but it reads the review queue and never writes to it.
 */
async function runPreview(deps: KnowledgeCommandDeps, values: Pick<KnowledgeCommandValues, 'out' | 'id'>): Promise<void> {
  const config = requireKnowledge(deps);
  const loaded = await loadDocuments(config, { approvals: new QuarantineStore(deps.storage.quarantineDir), secrets: deps.secrets });
  printLoad(deps.log, loaded);
  const chunker = new DocumentChunker(await openEmbedder(deps), deps.chunking.size, deps.chunking.overlap);

  const docs = values.id ? loaded.documents.filter((d) => d.document_id === values.id) : loaded.documents;
  if (values.id && !docs.length) throw new Error(`Document "${values.id}" not found in sources.`);
  const preview = docs.map((doc) => ({ ...doc, chunks: chunker.chunk(doc) }));

  const tokens = preview.flatMap((d) => d.chunks.map((c) => c.tokens));
  const byType: Record<string, number> = {};
  for (const d of preview) byType[d.source_type] = (byType[d.source_type] ?? 0) + 1;
  const log = deps.log;
  log(`\nDocuments: ${preview.length}`);
  log(`Chunks: ${tokens.length}`);
  if (tokens.length) {
    log(`Tokens per chunk: avg ${Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length)}, max ${Math.max(...tokens)}, min ${Math.min(...tokens)}`);
  }
  log(`Source types: ${Object.entries(byType).map(([t, n]) => `${t} ${n}`).join(', ')}`);

  if (values.id) {
    for (const doc of preview) {
      log(`\n=== ${doc.title} (${doc.url}) [${doc.source_type}, ${doc.language}]`);
      for (const c of doc.chunks) log(`\n--- chunk ${c.index} · ${c.tokens} tokens · section: ${c.section ?? '-'}\n${c.text}`);
    }
  }
  const out = resolve(values.out ?? DEFAULT_PREVIEW_OUT);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify({ documents: preview, skipped: loaded.skipped }, null, 2), 'utf8');
  log(`\nPreview written to ${out}`);
}

/** Routes one parsed command line to its command. The entry point only parses arguments. */
export async function runKnowledgeCommand(
  deps: KnowledgeCommandDeps,
  command: string | undefined,
  args: string[],
  values: KnowledgeCommandValues,
): Promise<void> {
  switch (command) {
    case 'index':
      return runIndex(deps, 'index', values.force);
    case 'update':
      return runIndex(deps, 'update', values.force);
    case 'delete':
      return runDelete(deps, values);
    case 'stats':
      return runStats(deps);
    case 'search':
      return runSearch(deps, args.join(' ') || undefined, values);
    case 'preview':
      return runPreview(deps, values);
    default:
      deps.log(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}
