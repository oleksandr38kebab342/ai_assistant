import { parseArgs } from 'node:util';
import { env } from '../config/env.js';
import { runKnowledgeCommand } from './commands.js';
import { createKnowledgeDeps } from './deps.js';

// Reads the process arguments; the settings come from the validated env via deps.ts.
async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: 'string' },
      url: { type: 'string' },
      all: { type: 'boolean' },
      yes: { type: 'boolean' },
      limit: { type: 'string' },
      type: { type: 'string' },
      lang: { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean' },
    },
  });
  const [command, ...args] = positionals;
  await runKnowledgeCommand(createKnowledgeDeps(env, (message = '') => console.log(message)), command, args, values);
}

main().catch((e: unknown) => {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
