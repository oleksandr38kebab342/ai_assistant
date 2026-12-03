/**
 * Measures the chat guards on tests/eval/guards.json.
 *
 *   tsx tests/eval/guards.ts                       stub LLM (deterministic)
 *   tsx tests/eval/guards.ts --llm --model qwen3:4b-instruct --url http://localhost:11434
 *   options: --only id,category   --json path
 *
 * Exit code is always 0: this is a measurement, not a gate.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripThinking } from '../../src/llm/think.js';
import { OllamaClient } from '../../src/ollama/client.js';
import {
  cannedReplies,
  formatTable,
  loadCases,
  ollamaSource,
  runCase,
  selectCases,
  stubLlm,
  summarize,
  type CaseResult,
  type LlmSource,
} from './guards-lib.js';

interface Args {
  llm: boolean;
  model: string;
  url: string;
  only: string[];
  json?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { llm: false, model: 'qwen3:4b-instruct', url: 'http://localhost:11434', only: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--llm') {
      args.llm = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      console.warn(`Ignored ${flag}: no value given`);
      continue;
    }
    i++;
    if (flag === '--model') args.model = value;
    else if (flag === '--url') args.url = value;
    else if (flag === '--only') args.only = value.split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--json') args.json = value;
    else {
      console.warn(`Unknown option ignored: ${flag}`);
      i--;
    }
  }
  return args;
}

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cases = selectCases(loadCases(), args.only);
  if (!cases.length) {
    console.log('No cases match --only.');
    return;
  }
  const canned = cannedReplies();
  const client = args.llm
    ? stripThinking(
        new OllamaClient({
          baseUrl: args.url,
          model: args.model,
          timeoutMs: 120_000,
          numCtx: 8192,
          maxTokens: 400,
          temperature: 0,
          keepAlive: '10m',
        }),
      )
    : undefined;
  const mode = client ? 'llm' : 'stub';
  console.log(`Guards evaluation: mode=${mode}${client ? ` model=${args.model} url=${args.url}` : ''} cases=${cases.length}`);

  const results: CaseResult[] = [];
  for (const [index, c] of cases.entries()) {
    const llm: LlmSource = client ? ollamaSource(client) : stubLlm(c.stub);
    const result = await runCase(c, llm, canned);
    results.push(result);
    const status = result.pass ? 'pass' : 'FAIL';
    console.log(`[${index + 1}/${cases.length}] ${status} ${c.id} -> ${result.outcome} (sources ${result.sources}, llm ${result.llmCalls})`);
  }

  const summary = summarize(results);
  console.log('');
  console.log(formatTable(results, summary));

  const failed = results.filter((r) => !r.pass);
  if (failed.length) {
    console.log('');
    console.log(`Failed cases (${failed.length}):`);
    for (const r of failed) {
      const note = r.knownGap ? ` [known gap: ${r.knownGap}]` : '';
      const detail = r.error ? `error: ${r.error}` : truncate(r.answer.replace(/\s+/g, ' '), 120);
      console.log(`- ${r.id} expect=${r.expect} outcome=${r.outcome} sources=${r.sources}${note}`);
      console.log(`    ${detail}`);
    }
  }

  if (args.json) {
    const path = resolve(args.json);
    writeFileSync(path, `${JSON.stringify({ mode, model: client ? args.model : null, results, summary }, null, 2)}\n`, 'utf8');
    console.log('');
    console.log(`JSON written: ${path}`);
  }
}

await main();
