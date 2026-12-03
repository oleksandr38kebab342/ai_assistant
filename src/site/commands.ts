import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { StorageConfig } from '../config/resolve.js';
import { primaryLanguage } from '../locale/index.js';
import { buildSitePack, createSitePack, PACK_DEFAULTS, readSitePack, writeSitePack } from './pack.js';
import type { ScanOptions, ScanResult } from './scan.js';
import { PLATFORM_PROFILES } from './platforms.js';

/**
 * Everything the site commands read from outside. The entry point (cli.ts) supplies the config paths
 * from the environment and the real scan; tests supply a temporary directory and a stand-in scan.
 */
export interface SiteCommandDeps {
  log: (message?: string) => void;
  warn: (message: string) => void;
  /** Where the site and knowledge configs live (SITE_CONFIG, KNOWLEDGE_CONFIG). */
  storage: Pick<StorageConfig, 'siteConfig' | 'knowledgeConfig'>;
  /** Looks at the site before a pack is made. The real one makes HTTP requests. */
  scan: (url: string, options?: ScanOptions) => Promise<ScanResult>;
}

function arg(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function has(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

/**
 * The locale a scanned page declares in `<html lang>`, when it is a plain two-letter language code
 * (the site schema's locale). Anything else, such as "english" or an empty value, is undefined and the
 * pack default applies.
 */
function localeFromScan(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const primary = primaryLanguage(language);
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
}

function writeIfFree(file: string, value: unknown, force: boolean): void {
  if (existsSync(file) && !force) throw new Error(`${file} already exists; pass --force to overwrite`);
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function usage(): string {
  return `Usage:
  npm run site:scan   -- --url https://example.com [--allow-private]
  npm run site:init   -- --url https://example.com [--name "Example"] [--max-pages 500] [--force] [--allow-private]
  npm run site:export -- --out site-pack.json
  npm run site:import -- --from site-pack.json [--out .] [--force]
  --allow-private: the site is on localhost or a private network; the scan reads it, and site:init
                   also writes the crawler source with allowPrivateNetworks (the crawl reads it too).`;
}

export async function scan(deps: SiteCommandDeps, args: string[]): Promise<void> {
  const url = arg(args, 'url');
  if (!url) throw new Error('--url is required');
  const result = await deps.scan(url, { maxPages: Number(arg(args, 'max-pages') ?? 200), allowPrivateNetworks: has(args, 'allow-private') });
  deps.log(`Title: ${result.title}`);
  deps.log(`Platform: ${PLATFORM_PROFILES[result.platform].label}`);
  deps.log(`Found: ${result.links.length} links (sitemap: ${result.sitemapFound ? 'yes' : 'no'})`);
  for (const link of result.links.slice(0, 20)) deps.log(`  ${link}`);
  for (const warning of result.warnings) deps.warn(`Warning: ${warning}`);
}

/** Writes the two configs the server and the indexer read, at the paths the environment names. */
export async function init(deps: SiteCommandDeps, args: string[]): Promise<void> {
  const url = arg(args, 'url');
  if (!url) throw new Error('--url is required');
  const force = has(args, 'force');
  const allowPrivateNetworks = has(args, 'allow-private');
  // The same scan the setup wizard runs, so the CLI and the wizard agree on whether a sitemap exists.
  const scanned = await deps.scan(url, { allowPrivateNetworks });
  for (const warning of scanned.warnings) deps.warn(`Warning: ${warning}`);
  const maxPages = Number(arg(args, 'max-pages') ?? PACK_DEFAULTS.maxPages);
  // --locale wins; otherwise the start page's <html lang> decides; otherwise the pack default (uk).
  const explicitLocale = arg(args, 'locale');
  const scannedLocale = localeFromScan(scanned.language);
  // One creator for the wizard and the CLI (site/pack.ts): the same id, names and defaults.
  const pack = buildSitePack({
    url,
    id: arg(args, 'id'),
    name: arg(args, 'name'),
    locale: explicitLocale ?? scannedLocale,
    maxPages,
    useSitemap: scanned.sitemapFound,
    platform: scanned.platform,
    allowPrivateNetworks,
  });
  const localeSource = explicitLocale ? '--locale' : scannedLocale ? '<html lang>' : 'default';
  deps.log(`locale: ${pack.site.locale} (from ${localeSource})`);

  writeIfFree(deps.storage.siteConfig, pack.site, force);
  writeIfFree(deps.storage.knowledgeConfig, pack.knowledge, force);
  deps.log(
    `Wrote ${deps.storage.siteConfig} (${pack.site.id}) and ${deps.storage.knowledgeConfig} (${maxPages} pages max, sitemap: ${scanned.sitemapFound ? 'yes' : 'no'}).`,
  );
  deps.log('Next: npm run knowledge:index -- --force');
}

function exportPack(deps: SiteCommandDeps, args: string[]): void {
  const out = arg(args, 'out') ?? 'site-pack.json';
  const pack = createSitePack(arg(args, 'site') ?? deps.storage.siteConfig, arg(args, 'knowledge') ?? deps.storage.knowledgeConfig);
  writeSitePack(out, pack);
  deps.log(`Exported ${pack.site.id} (${pack.knowledge.sources.length} sources) to ${resolve(out)}`);
}

function importPack(deps: SiteCommandDeps, args: string[]): void {
  const from = arg(args, 'from');
  if (!from) throw new Error('--from is required');
  const pack = readSitePack(from);
  const out = resolve(arg(args, 'out') ?? '.');
  mkdirSync(out, { recursive: true });
  const force = has(args, 'force');
  writeIfFree(join(out, 'site.config.json'), pack.site, force);
  writeIfFree(join(out, 'knowledge.config.json'), pack.knowledge, force);
  deps.log(`Imported ${pack.site.id} into ${out}. Next: npm run knowledge:index -- --force`);
}

/** Routes one command line to its command; unknown or missing commands print the usage. */
export async function runSiteCommand(deps: SiteCommandDeps, command: string | undefined, args: string[]): Promise<void> {
  switch (command) {
    case 'scan':
      return scan(deps, args);
    case 'init':
      return init(deps, args);
    case 'export':
      return exportPack(deps, args);
    case 'import':
      return importPack(deps, args);
    default:
      deps.log(usage());
      process.exitCode = command ? 1 : 0;
  }
}
