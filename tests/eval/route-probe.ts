/**
 * Route probe: for a fixed set of questions prints which retrieval routes fire and the ids of the
 * chunks that reach the context, using the live index (read only). Run before and after a change to
 * the routing rules and diff the output; `--lists` also extracts the master's programmes with the LLM.
 *
 *   npx tsx tests/eval/route-probe.ts [--lists] [--models <dir>]
 */
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { lists: { type: 'boolean' }, models: { type: 'string' } } });
if (values.models) process.env.MODELS_CACHE_DIR = values.models;

const { env } = await import('../../src/config/env.js');
const { createQdrantClient } = await import('../../src/qdrant/client.js');
const { KnowledgeRepository } = await import('../../src/qdrant/repository.js');
const { Embedder } = await import('../../src/rag/embedding.js');
const { createRetriever } = await import('../../src/rag/factory.js');
const turn = await import('../../src/rag/turn.js');
const { normalizeQuestion } = await import('../../src/chat/normalize.js');
const { buildContext } = await import('../../src/rag/context.js');

interface Probe {
  /** What the visitor typed. */
  original: string;
  /** The search wording (the rewrite in the site language); defaults to the original. */
  search?: string;
  previous?: string;
}

const PROBES: Probe[] = [
  { original: 'Хто директор?' },
  { original: 'Скільки коштує навчання?' },
  { original: 'Які спеціальності є?' },
  { original: 'Які магістерські програми є?' },
  { original: 'Які бакалаврські програми є?' },
  { original: 'А його пошта?', previous: 'Хто директор?' },
  { original: 'А скільки йде навчання на магістратурі?' },
  { original: 'Де дізнатися вартість навчання?' },
  { original: 'Хто такий Рябий?' },
  { original: 'Які освітні програми аспірантури є?' },
  // English and Polish, as typed and with the rewrite the search plan would produce
  { original: 'Who is the director?' },
  { original: 'Who is the director?', search: 'Хто директор?' },
  { original: 'How much does tuition cost?', search: 'Скільки коштує навчання?' },
  { original: "What master's programmes are there?" },
  { original: "What master's programmes are there?", search: 'Які магістерські програми є?' },
  { original: 'What bachelor programmes do you offer?', search: 'Які бакалаврські програми є?' },
  { original: 'And his email?', search: 'А його пошта?', previous: 'Хто директор?' },
  { original: 'Kto jest dyrektorem?', search: 'Хто директор?' },
  { original: 'Ile kosztują studia?', search: 'Скільки коштує навчання?' },
  { original: 'Jakie są programy magisterskie?' },
  { original: 'Jakie są programy magisterskie?', search: 'Які магістерські програми є?' },
];

const embedder = await Embedder.create({
  model: env.EMBEDDING_MODEL,
  dtype: env.EMBEDDING_DTYPE,
  batchSize: env.EMBEDDING_BATCH_SIZE,
  cacheDir: env.MODELS_CACHE_DIR,
});
const client = createQdrantClient({ url: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY, timeoutMs: env.QDRANT_TIMEOUT_MS });
const retriever = createRetriever(env, embedder, new KnowledgeRepository(client, env.QDRANT_COLLECTION), undefined, { topK: 5, mode: 'hybrid' });

const countTokens = (text: string) => Math.ceil(text.length / 3);
let masterChunks: Awaited<ReturnType<typeof turn.retrieveForTurn>> = [];
let masterQuestion = '';

for (const probe of PROBES) {
  const original = normalizeQuestion(probe.original);
  const search = probe.search ? normalizeQuestion(probe.search) : original;
  const listQuestion = turn.overviewQuestion(search, original);
  const routes = [
    turn.isPersonQuestion(search, probe.previous) && 'person',
    turn.isPriceOverview(search) && 'price',
    (turn.isProgrammeOverview(search) || turn.isProgrammeOverview(original)) && 'programmes',
  ].filter(Boolean);
  const chunks = await turn.retrieveForTurn(retriever, listQuestion ?? search, probe.previous, 3, original);
  console.log(`Q: ${probe.original}${probe.search ? ` => ${probe.search}` : ''}${probe.previous ? ` (after "${probe.previous}")` : ''}`);
  console.log(`   normalized: ${original}`);
  console.log(`   routes: ${routes.join(',') || '-'}  list: ${listQuestion ?? '-'}`);
  console.log(`   chunks: ${chunks.map((c) => c.id).join(' ')}`);
  if (probe.original === 'Які магістерські програми є?') {
    masterChunks = chunks;
    masterQuestion = listQuestion ?? search;
  }
}

if (values.lists) {
  const { selectLlm } = await import('../../src/llm/select.js');
  const { extractListItems } = await import('../../src/chat/list-extract.js');
  const llm = selectLlm(env);
  const used = buildContext(masterChunks, env.MAX_CONTEXT_TOKENS, countTokens).used;
  const items = await extractListItems(llm, masterQuestion, used);
  console.log(`\nMaster's programmes (${items.length}):`);
  for (const item of items) console.log(`   - ${item.text}`);
}
