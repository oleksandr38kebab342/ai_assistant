import { existsSync } from 'node:fs';
import { explicitEnvKeys, type Env, type EnvKey } from '../config/env.js';
import { loadKnowledgeConfig } from '../config/knowledge.js';
import { resolveCollectionName, resolveStorage } from '../config/resolve.js';
import { envSecret, type SecretReader } from '../config/secrets.js';
import { loadSiteConfig, type SiteConfig } from '../site/config.js';
import type { KnowledgeCommandDeps } from './commands.js';

/**
 * The dependencies of the knowledge commands, built from one validated env. cli.ts and the tests use
 * this same function, so a test exercises the wiring the command line runs.
 *
 * knowledge.config.json is read lazily: index, update and preview need it (via `knowledge()` and
 * `siteLocale()`). stats reads its section types and tolerates a broken file; search and delete never read it.
 * A broken site.config.json does stop every command: each needs the collection name, see below.
 *
 * The collection is the one the server reads (resolveCollectionName), so the CLI and the server agree
 * on it. The site pack is read when a command first needs the collection. A pack that exists but does
 * not load is an error: indexing into a guessed collection would leave the server reading an empty one.
 */
export function createKnowledgeDeps(
  env: Env,
  log: (message?: string) => void,
  secrets: SecretReader = envSecret,
  explicit: ReadonlySet<EnvKey> = explicitEnvKeys,
): KnowledgeCommandDeps {
  let collection: string | undefined;
  const collectionName = (): string => {
    if (collection === undefined) {
      const site: SiteConfig | undefined = existsSync(env.SITE_CONFIG) ? loadSiteConfig(env.SITE_CONFIG) : undefined;
      collection = resolveCollectionName(env, site, explicit);
    }
    return collection;
  };
  return {
    log,
    storage: resolveStorage(env),
    knowledge: () => (existsSync(env.KNOWLEDGE_CONFIG) ? loadKnowledgeConfig(env.KNOWLEDGE_CONFIG) : undefined),
    siteLocale: () => (existsSync(env.SITE_CONFIG) ? loadSiteConfig(env.SITE_CONFIG).locale : undefined),
    secrets,
    qdrant: {
      url: env.QDRANT_URL,
      apiKey: env.QDRANT_API_KEY,
      timeoutMs: env.QDRANT_TIMEOUT_MS,
      get collection() {
        return collectionName();
      },
    },
    chunking: { size: env.CHUNK_SIZE, overlap: env.CHUNK_OVERLAP },
    embedding: { model: env.EMBEDDING_MODEL, dtype: env.EMBEDDING_DTYPE, batchSize: env.EMBEDDING_BATCH_SIZE, cacheDir: env.MODELS_CACHE_DIR },
    retrieval: env,
  };
}
