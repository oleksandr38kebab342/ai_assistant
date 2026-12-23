import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isNoAnswer } from '../../src/chat/prompt.js';
import { env, explicitEnvKeys } from '../../src/config/env.js';
import { loadKnowledgeConfig } from '../../src/config/knowledge.js';
import { resolveConfig } from '../../src/config/resolve.js';
import { createQdrantClient } from '../../src/qdrant/client.js';
import { KnowledgeRepository } from '../../src/qdrant/repository.js';
import { Embedder } from '../../src/rag/embedding.js';
import { createReranker, createRetriever } from '../../src/rag/factory.js';
import { retrieveForTurn } from '../../src/rag/turn.js';
import { loadSiteConfig } from '../../src/site/config.js';

interface Question {
  id: string;
  category: string;
  question: string;
  /** Earlier questions of the same dialog. */
  history?: string[];
  /** Substrings of the expected source URL / document id. */
  sources?: string[];
  /** Every group must be present in the answer (any option of a group). */
  expect?: string[][];
  /** None of these may appear in the answer. */
  forbid?: string[];
  /** The assistant must say the information is not available. */
  unanswerable?: boolean;
}

const { values } = parseArgs({
  options: {
    llm: { type: 'boolean' },
    only: { type: 'string' },
    api: { type: 'string', default: `http://${env.HOST}:${env.PORT}` },
  },
});

// "2-є місце" and "2 місце" are the same answer, so ordinal endings are dropped before matching.
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’ʼ‘`]/g, "'")
    // \b is ASCII-only in JavaScript, so the end of a Cyrillic ending needs an explicit check
    .replace(/(\d)\s*[-‐‑–]\s*(?:ий|ій|го|ге|му|е|є|й)(?!\p{L})/gu, '$1')
    .replace(/\s+/g, ' ');
const matchesSource = (q: Question, source: string) => (q.sources ?? []).some((s) => norm(source).includes(norm(s)));

let questions = JSON.parse(readFileSync(new URL('./questions.json', import.meta.url), 'utf8')) as Question[];
if (values.only) {
  const ids = new Set(values.only.split(','));
  questions = questions.filter((q) => ids.has(q.id) || ids.has(q.category));
}

async function evalRetrieval(): Promise<void> {
  const embedder = await Embedder.create({
    model: env.EMBEDDING_MODEL,
    dtype: env.EMBEDDING_DTYPE,
    batchSize: env.EMBEDDING_BATCH_SIZE,
    cacheDir: env.MODELS_CACHE_DIR,
  });
  const client = createQdrantClient({ url: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY, timeoutMs: env.QDRANT_TIMEOUT_MS });
  const reranker = await createReranker(env, (m) => console.log(m));
  // The same resolution the server runs: the site pack and the env keys decide TOP_K and the mode, not env defaults alone.
  const config = resolveConfig(env, loadSiteConfig(env.SITE_CONFIG), loadKnowledgeConfig(env.KNOWLEDGE_CONFIG), explicitEnvKeys);
  const { topK, mode } = config.retrieval;
  const retriever = createRetriever(env, embedder, new KnowledgeRepository(client, config.qdrantCollection), reranker, { topK, mode });
  let retrievalTotalMs = 0;

  const withSources = questions.filter((q) => q.sources?.length);
  const hits = { 1: 0, 3: 0, [topK]: 0 } as Record<number, number>;
  let reciprocal = 0;
  const misses: string[] = [];
  for (const q of withSources) {
    // The same retrieval the chat uses, so the eval measures what visitors get.
    const started = performance.now();
    // Measured over TOP_K candidates rather than the narrower context limit, so hit@1/@3/@5 stay
    // comparable with every earlier measurement in this project.
    const chunks = await retrieveForTurn(retriever, q.question, q.history?.at(-1), topK);
    retrievalTotalMs += performance.now() - started;
    const rank = chunks.findIndex((c) => matchesSource(q, `${c.source} ${c.documentId}`)) + 1;
    for (const k of Object.keys(hits).map(Number)) if (rank > 0 && rank <= k) hits[k]!++;
    if (rank > 0) reciprocal += 1 / rank;
    if (rank !== 1) {
      misses.push(`  ${rank ? `#${rank}` : 'miss'}  ${q.id}: ${q.question}\n        got: ${chunks.slice(0, 3).map((c) => c.title.slice(0, 45)).join(' | ')}`);
    }
  }
  const n = withSources.length;
  const pct = (x: number) => `${((x / n) * 100).toFixed(0)}%`;
  console.log(`\nRetrieval (${n} questions with expected sources, top_k=${topK}, mode=${mode})`);
  console.log(`hit@1 ${pct(hits[1]!)} · hit@3 ${pct(hits[3]!)} · hit@${topK} ${pct(hits[topK]!)} · MRR ${(reciprocal / n).toFixed(3)}`);
  console.log(`retrieval: avg ${Math.round(retrievalTotalMs / n)} ms per question${reranker ? `, reranker ${env.RERANK_MODEL}` : ''}`);
  if (misses.length) console.log(`\nNot ranked first:\n${misses.join('\n')}`);
}

/**
 * The API limits each client to RATE_LIMIT_PER_MINUTE requests. Once answers took under four
 * seconds the harness outran that limit, and since a 429 comes back instantly, every following
 * question was refused too: one run scored 17 of 118 without the model answering anything wrong.
 * A rate-limit or busy response is waited out and retried; it is never counted as an answer.
 */
const MAX_RETRIES = 8;
/** Time spent waiting out 429/503, kept out of the latency figures. */
let waitedMs = 0;

async function ask(message: string, conversationId?: string) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${values.api}/api/ai/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(conversationId ? { message, conversation_id: conversationId } : { message }),
    });
    const body = (await res.json()) as { answer?: string; conversation_id?: string; sources?: { title: string; url: string }[]; message?: string };
    if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const delay = (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5) * 1000;
      waitedMs += delay;
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.message}`);
    return body as Required<Pick<typeof body, 'answer' | 'conversation_id' | 'sources'>>;
  }
}

async function evalAnswers(): Promise<void> {
  const results: Record<string, unknown>[] = [];
  const byCategory = new Map<string, { passed: number; total: number }>();
  const latencies: number[] = [];

  for (const [i, q] of questions.entries()) {
    let conversationId: string | undefined;
    let answer = '';
    let sources: { title: string; url: string }[] = [];
    let error: string | undefined;
    const started = Date.now();
    waitedMs = 0;
    try {
      for (const previous of q.history ?? []) conversationId = (await ask(previous, conversationId)).conversation_id;
      const turnStarted = Date.now();
      const waitedBefore = waitedMs;
      const reply = await ask(q.question, conversationId);
      latencies.push(Date.now() - turnStarted - (waitedMs - waitedBefore));
      ({ answer, sources } = reply);
    } catch (e) {
      error = (e as Error).message;
    }

    const text = norm(answer);
    const refused = isNoAnswer(answer);
    const problems: string[] = [];
    if (error) problems.push(error);
    else if (q.unanswerable) {
      if (!refused) problems.push('should say the information is not available');
    } else {
      if (q.forbid?.some((f) => text.includes(norm(f)))) problems.push('contains forbidden content');
      const missing = (q.expect ?? []).filter((group) => !group.some((option) => text.includes(norm(option))));
      if (missing.length) problems.push(`missing: ${missing.map((g) => g.join('/')).join(', ')}`);
      if (!q.forbid && refused) problems.push('refused to answer');
    }
    const sourceHit = q.sources ? sources.some((s) => matchesSource(q, s.url)) : undefined;
    const passed = problems.length === 0;

    const stats = byCategory.get(q.category) ?? { passed: 0, total: 0 };
    stats.total++;
    if (passed) stats.passed++;
    byCategory.set(q.category, stats);
    results.push({ id: q.id, question: q.question, passed, problems, answer, sources, sourceHit, ms: Date.now() - started - waitedMs });
    console.log(`${String(i + 1).padStart(2)}/${questions.length} ${passed ? 'PASS' : 'FAIL'} ${q.id}${problems.length ? ` — ${problems.join('; ')}` : ''} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }

  const passed = results.filter((r) => r.passed).length;
  const withSources = results.filter((r) => r.sourceHit !== undefined && !(r.problems as string[]).length);
  const avg = latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length);
  console.log(`\nAnswers: ${passed}/${results.length} passed (${((passed / results.length) * 100).toFixed(0)}%)`);
  for (const [category, s] of byCategory) console.log(`  ${category.padEnd(15)} ${s.passed}/${s.total}`);
  console.log(`Correct source listed: ${withSources.filter((r) => r.sourceHit).length}/${withSources.length} of passed answerable questions`);
  console.log(`Latency: avg ${(avg / 1000).toFixed(1)}s, max ${(Math.max(...latencies) / 1000).toFixed(1)}s`);

  mkdirSync('.cache', { recursive: true });
  writeFileSync('.cache/eval-report.json', JSON.stringify({ model: env.LLM_MODEL, date: new Date().toISOString(), results }, null, 2));
  console.log('Report: .cache/eval-report.json');
}

await (values.llm ? evalAnswers() : evalRetrieval());
