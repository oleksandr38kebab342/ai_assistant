import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSiteCommand, type SiteCommandDeps } from '../../src/site/commands.js';
import { readSitePack } from '../../src/site/pack.js';
import type { ScanResult } from '../../src/site/scan.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Temporary folder with the storage paths the command writes to, and a scan that makes no requests. */
function setup(sitemapFound = true, language?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'site-cli-'));
  dirs.push(dir);
  const scanResult: ScanResult = {
    startUrl: 'https://example.org/',
    title: 'Example',
    language,
    links: [],
    sitemapFound,
    warnings: [],
    platform: 'unknown',
  };
  const deps: SiteCommandDeps = {
    log: () => {},
    warn: () => {},
    storage: { siteConfig: join(dir, 'site.config.json'), knowledgeConfig: join(dir, 'knowledge.config.json') },
    scan: async () => scanResult,
  };
  return { dir, deps };
}

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('site:init and site:export (step 2.6: the commands run on injected dependencies)', () => {
  it('writes both configs at the storage paths, with the given URL and page limit', async () => {
    const { deps } = setup(true);
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/', '--max-pages', '40']);

    expect(readJson(deps.storage.siteConfig)).toMatchObject({ id: 'example-org' });
    const knowledge = readJson(deps.storage.knowledgeConfig) as { sources: Record<string, unknown>[] };
    expect(knowledge.sources[0]).toMatchObject({ type: 'crawler', startUrl: 'https://example.org/', maxPages: 40, useSitemap: true });
  });

  it('records the scan’s sitemap fact in the crawler source', async () => {
    const { deps } = setup(false);
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    const knowledge = readJson(deps.storage.knowledgeConfig) as { sources: { useSitemap: boolean }[] };
    expect(knowledge.sources[0]!.useSitemap).toBe(false);
  });

  it('refuses to overwrite existing configs without --force, and --force replaces them', async () => {
    const { deps } = setup();
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    await expect(runSiteCommand(deps, 'init', ['--url', 'https://example.org/'])).rejects.toThrow(/already exists/);

    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/', '--name', 'Other name', '--force']);
    expect((readJson(deps.storage.siteConfig) as { name: string }).name).toBe('Other name');
  });

  it('exports a valid pack from the storage paths', async () => {
    const { dir, deps } = setup();
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    const out = join(dir, 'pack.json');
    await runSiteCommand(deps, 'export', ['--out', out]);
    const pack = readSitePack(out);
    expect(pack.site.id).toBe('example-org');
    expect(pack.knowledge.sources[0]).toMatchObject({ type: 'crawler', startUrl: 'https://example.org/' });
  });
});

describe('site:init locale: --locale, then the start page’s <html lang>, then the pack default', () => {
  const siteLocale = (deps: SiteCommandDeps) => (readJson(deps.storage.siteConfig) as { locale: string }).locale;

  it('takes the scanned <html lang> when no --locale is given, and the knowledge default follows it', async () => {
    const { deps } = setup(true, 'en');
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    expect(siteLocale(deps)).toBe('en');
    expect((readJson(deps.storage.knowledgeConfig) as { defaultLanguage: string }).defaultLanguage).toBe('en');
  });

  it('--locale wins over the scanned language', async () => {
    const { deps } = setup(true, 'en');
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/', '--locale', 'pl']);
    expect(siteLocale(deps)).toBe('pl');
  });

  it('a scanned value that is not a two-letter code is ignored and the pack default applies', async () => {
    const { deps } = setup(true, 'english');
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    expect(siteLocale(deps)).toBe('uk');
  });

  it('a scanned value is lowercased before it is checked', async () => {
    const { deps } = setup(true, 'EN-us');
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    expect(siteLocale(deps)).toBe('en');
  });

  it('without any language on the page the pack default applies', async () => {
    const { deps } = setup(true, undefined);
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    expect(siteLocale(deps)).toBe('uk');
  });

  it('logs the locale it wrote and where it came from', async () => {
    const { deps } = setup(true, 'en');
    const logs: string[] = [];
    deps.log = (message = '') => logs.push(message);
    await runSiteCommand(deps, 'init', ['--url', 'https://example.org/']);
    expect(logs).toContain('locale: en (from <html lang>)');
  });
});
