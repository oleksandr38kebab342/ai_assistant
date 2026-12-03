import { writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { buildApp } from './app.js';
import { AuthStore } from './auth/store.js';
import { SessionStore } from './auth/session.js';
import { ConversationStore } from './chat/history.js';
import { ChatService } from './chat/service.js';
import { primaryLanguage } from './locale/index.js';
import { QuestionStore, isStorableQuestion } from './chat/unanswered.js';
import { join } from 'node:path';
import { DEFAULT_QDRANT_COLLECTION, env, explicitEnvKeys } from './config/env.js';
import { loadKnowledgeConfig } from './config/knowledge.js';
import { describeOverrides, indexingConfig, isWeakToken, resolveConfig } from './config/resolve.js';
import { describeContractDrift } from './knowledge/index-contract.js';
import { KnowledgeIndexer } from './knowledge/indexer.js';
import { loadDocuments } from './knowledge/loaders/index.js';
import { MIN_WEBHOOK_SECRET, ReindexScheduler } from './knowledge/webhook.js';
import { QuarantineStore } from './security/quarantine.js';
import { envSecret } from './config/secrets.js';
import { createLlmTokenCounter } from './ollama/tokenizer.js';
import { assertQdrantReachable, createQdrantClient } from './qdrant/client.js';
import { configuredCollection, resolveCollection } from './qdrant/collection.js';
import { KnowledgeRepository } from './qdrant/repository.js';
import { Embedder } from './rag/embedding.js';
import { createReranker, createRetriever } from './rag/factory.js';
import { selectLlm } from './llm/select.js';
import type { LlmChain } from './llm/events.js';
import { AlertStore } from './alerts/store.js';
import { AlertNotifier, alertFromChainEvent, alertFromQuestion } from './alerts/notifier.js';
import { sendTelegram } from './alerts/telegram.js';
import { loadSiteConfig } from './site/config.js';

async function main(): Promise<void> {
  const site = loadSiteConfig(env.SITE_CONFIG);
  const knowledge = loadKnowledgeConfig(env.KNOWLEDGE_CONFIG);
  const config = resolveConfig(env, site, knowledge, explicitEnvKeys);
  const client = createQdrantClient({ url: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY, timeoutMs: env.QDRANT_TIMEOUT_MS });
  await assertQdrantReachable(client, env.QDRANT_URL);
  // An index built under the legacy default name is still found when nothing names the collection.
  const chosen = await configuredCollection(client, config.qdrantCollection, DEFAULT_QDRANT_COLLECTION);
  const collectionName = chosen.name;
  const collection = await resolveCollection(client, collectionName);
  if (!collection) {
    throw new Error(
      `Collection "${collectionName}" does not exist. Run "npm run knowledge:index" first. ` +
        'If this index was built before the collection name started to follow the site id, ' +
        'set QDRANT_COLLECTION=<old name> in .env.',
    );
  }
  // Addressed by the public name, which is an alias: a full re-index swaps it underneath us.
  const repository = new KnowledgeRepository(client, collectionName);

  const embedder = await Embedder.create({
    model: env.EMBEDDING_MODEL,
    dtype: env.EMBEDDING_DTYPE,
    batchSize: env.EMBEDDING_BATCH_SIZE,
    cacheDir: env.MODELS_CACHE_DIR,
  });
  const startup: string[] = [];
  const reranker = await createReranker(env, (m) => startup.push(m));
  const retriever = createRetriever(env, embedder, repository, reranker, {
    topK: config.retrieval.topK,
    mode: config.retrieval.mode,
  });
  const llm: LlmChain = selectLlm(env);
  const history = new ConversationStore(config.history.maxMessages, config.history.ttlMs);
  const questions = new QuestionStore(config.storage.questionsDir);
  const warnings: string[] = [];
  if (chosen.legacy) {
    warnings.push(`Using the legacy collection "${collectionName}": set QDRANT_COLLECTION=${collectionName} in .env to make it explicit.`);
  }
  const countLlmTokens = await createLlmTokenCounter(env.LLM_TOKENIZER, env.MODELS_CACHE_DIR, (m) => warnings.push(m));
  // The logger exists only once the app is built; the guard fires later, at request time.
  let log: { warn: (o: object) => void; info: (o: object) => void } | undefined;
  // Telegram alerts: the bot tokens live in AUTH_DIR/alerts.json. A broken file does not stop the chat: the
  // store starts empty, refuses writes (the tokens in the file are not overwritten) and the start logs a warning.
  const alertStore = new AlertStore(join(config.storage.authDir, 'alerts.json'));
  if (alertStore.loadError) warnings.push(`Telegram alerts are off: ${alertStore.loadError}`);
  const notifier = new AlertNotifier({
    store: alertStore,
    send: sendTelegram,
    siteName: config.siteName,
    log: (entry) => log?.warn(entry),
  });
  const chat = new ChatService(retriever, llm, history, countLlmTokens, {
    siteName: config.siteName,
    tone: config.chat.tone,
    locale: config.chat.locale,
    languages: config.chat.languages,
    maxWords: config.chat.maxWords,
    topics: config.chat.topics,
    requireTopic: config.chat.requireTopic,
    topicFromData: config.chat.topicFromData,
    rewriteQueries: config.chat.rewriteQueries,
    extractLists: config.chat.extractLists,
    maxContextTokens: config.chat.maxContextTokens,
    numCtx: config.chat.numCtx,
    maxAnswerTokens: config.chat.maxAnswerTokens,
    contextChunks: config.retrieval.contextChunks,
    nameGuard: config.chat.nameGuard,
    injectionGuard: config.chat.injectionGuard,
    onUnsupportedNames: (names, question, refused) =>
      log?.warn({ event: 'name_guard', names, refused, ...(config.http.logQueries ? { query: question } : {}) }),
    onUnsupportedFacts: (facts, question, refused) =>
      log?.warn({ event: 'fact_guard', facts, refused, ...(config.http.logQueries ? { query: question } : {}) }),
    onSuspiciousChunk: (chunk, reasons) =>
      log?.warn({ event: 'suspicious_chunk', source: chunk.source, reasons }),
    onUnanswered: (question, language) => {
      // Topic keywords are written in the site language; do not use them to reject a question in another language.
      const topics = language === primaryLanguage(config.chat.locale) ? config.chat.topics : [];
      if (!isStorableQuestion(question, topics)) return false;
      try {
        const record = questions.add(question);
        // Only the first time a question is asked: a repeat bumps the count and is not a new alert.
        if (record.count === 1) notifier.notify(alertFromQuestion(question));
        return true;
      } catch {
        return false;
      }
    },
  });

  // Admin panel indexes manual records and uploads into the live collection at runtime, so it
  // reuses the same chunker settings the full re-index uses (section types, PDF/OCR options).
  const indexer = new KnowledgeIndexer({
    client,
    repository,
    embedder,
    chunkSize: config.indexing.chunkSize,
    chunkOverlap: config.indexing.chunkOverlap,
    sectionTypes: config.indexing.sectionTypes,
    log: () => {},
  });
  const admin = {
    indexer,
    questions,
    pdf: {
      maxPages: config.indexing.pdfMaxPages,
      ocr: config.indexing.ocr,
    },
    html: config.indexing.html,
    // Manual records and uploads are written in the site language, like the chat answers.
    language: primaryLanguage(config.chat.locale),
    alerts: { store: alertStore, send: sendTelegram, siteName: config.siteName },
  };

  // CMS webhook: the same incremental update as "knowledge:update", in the server. The knowledge
  // config is read again for every run, so a source added since startup is included.
  let webhookLog: ((message: string) => void) | undefined;
  const reindex = new ReindexScheduler(
    async () => {
      const knowledge = loadKnowledgeConfig(env.KNOWLEDGE_CONFIG);
      const loaded = await loadDocuments(indexingConfig(knowledge, config.storage, config.chat.locale), {
        quarantine: new QuarantineStore(config.storage.quarantineDir),
        secrets: envSecret,
      });
      // As in knowledge:update: a source that did not load in full must not prune its documents.
      const stats = await indexer.update(loaded.documents, { allowDeletions: loaded.incomplete.length === 0 });
      const { documents, created, changed, unchanged, deleted, deletionsSkipped, errors } = stats;
      return { documents, created, changed, unchanged, deleted, deletionsSkipped, errors };
    },
    env.WEBHOOK_DEBOUNCE_MS,
    (message) => webhookLog?.(message),
  );

  const authStore = new AuthStore(join(config.storage.authDir, 'users.json'), join(config.storage.authDir, 'audit.log'));
  const bootstrap = authStore.bootstrap({ email: config.auth.adminEmail, password: config.auth.adminPassword });
  if (bootstrap.generatedPassword) {
    mkdirSync(config.storage.authDir, { recursive: true });
    const passwordFile = join(config.storage.authDir, 'initial-password.txt');
    writeFileSync(passwordFile, `email: ${config.auth.adminEmail}\npassword: ${bootstrap.generatedPassword}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(passwordFile, 0o600);
    console.log(`Initial admin password written to ${passwordFile}`);
  }
  const auth = {
    store: authStore,
    sessions: new SessionStore(config.auth.sessionTtlHours),
    ttlHours: config.auth.sessionTtlHours,
    secureCookie: config.auth.secureCookie,
    cookieName: config.auth.cookieName,
    cookiePath: config.auth.cookiePath,
  };

  const app = await buildApp({
    http: config.http,
    adminConfig: config.admin,
    storage: config.storage,
    retriever,
    chat,
    llm,
    chain: llm,
    repository,
    admin,
    site,
    auth,
    webhook: { secret: env.WEBHOOK_SECRET, scheduler: reindex },
  });
  log = app.log;
  // Every chain event is logged (no question text in it); the failures that matter go to the Telegram destinations too.
  llm.onEvent((event) => {
    const failed = event.type === 'primary_failed' || event.type === 'fallback_failed' || event.type === 'all_failed';
    const entry = {
      event: 'llm_chain_event',
      type: event.type,
      ...(event.type === 'all_failed' ? { links: event.errors.map((failure) => failure.link.id) } : { link: event.link.id }),
      ...('error' in event ? { error: event.error } : {}),
    };
    if (failed) app.log.warn(entry);
    else app.log.info(entry);
    const alert = alertFromChainEvent(event, llm.status());
    if (alert) notifier.notify(alert);
  });
  webhookLog = (message) => app.log.info({ event: 'webhook_reindex' }, message);
  if (env.WEBHOOK_SECRET && env.WEBHOOK_SECRET.length < MIN_WEBHOOK_SECRET) {
    app.log.warn(`WEBHOOK_SECRET is shorter than ${MIN_WEBHOOK_SECRET} characters; the CMS webhook stays off.`);
  }
  for (const message of startup) app.log.info(message);
  for (const warning of warnings) app.log.warn(warning);
  // Env keys that replace a different site-pack value: a later edit of that value would be ignored.
  for (const line of describeOverrides(env, site, explicitEnvKeys)) app.log.warn(line);
  app.log.info(`Instance: ${config.instanceId ?? 'none'}`);
  app.log.info(`Knowledge collection: ${collectionName}${collection === collectionName ? '' : ` -> ${collection}`}`);
  // Chunks stored under another index contract (tokenizer, embedding model, chunking) degrade search
  // without any error, so say so. The check only reads; a failure must not stop the server.
  try {
    const counts = await repository.contractCounts(indexer.contract);
    for (const warning of describeContractDrift(collectionName, counts)) app.log.warn(warning);
  } catch (e) {
    app.log.warn(`Cannot check the index contract: ${e instanceof Error ? e.message : String(e)}`);
  }
  // The break-glass token can write from any client that presents it: warn instead of silently
  // accepting a value a wordlist would find.
  if (config.admin.token && isWeakToken(config.admin.token)) {
    app.log.warn('ADMIN_TOKEN looks weak (short or a predictable pattern); use at least 32 random characters.');
  }

  const health = await llm.health();
  if (config.provider === 'openai') {
    // Ollama advice (native URL, ollama pull) would mislead for any other endpoint.
    if (!health.ok) app.log.warn(`LLM endpoint is not reachable: ${health.error}`);
    else if (!health.modelAvailable) app.log.warn(`Model ${env.LLM_MODEL} is not listed by the LLM endpoint.`);
  } else if (!health.ok) app.log.warn(`Ollama is not reachable at ${env.OLLAMA_URL}: ${health.error}`);
  else if (!health.modelAvailable) app.log.warn(`Model ${env.LLM_MODEL} is not pulled. Run: ollama pull ${env.LLM_MODEL}`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      app.log.info(`${signal} received, shutting down`);
      void app.close().then(() => process.exit(0));
    });
  }
  await app.listen({ host: env.HOST, port: env.PORT });
  if (config.http.serveSiteDir) app.log.info(`Site with the chat widget: http://${env.HOST}:${env.PORT}/`);
}

main().catch((e: unknown) => {
  console.error(`Failed to start: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
