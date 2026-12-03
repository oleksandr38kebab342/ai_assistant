import { env } from '../config/env.js';
import { resolveStorage } from '../config/resolve.js';
import { runSiteCommand, type SiteCommandDeps } from './commands.js';
import { scanSite } from './scan.js';

// The only place that turns the process environment and the real scan into the command's dependencies.
const [command, ...args] = process.argv.slice(2);
const deps: SiteCommandDeps = {
  log: (message = '') => console.log(message),
  warn: (message) => console.warn(message),
  storage: resolveStorage(env),
  scan: scanSite,
};

runSiteCommand(deps, command, args).catch((e: unknown) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exitCode = 1;
});
