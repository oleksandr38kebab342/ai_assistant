// Golden output of the crawler on every fixture site: each document field for field, and what was
// skipped. A change to the loaders or the pipeline that changes what gets indexed fails here; when the
// change is intended, regenerate with W5_UPDATE_GOLDEN=1 and review the diff of the golden file.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { crawlSite } from './support/loaders.js';
import { buildSitePack } from '../../src/site/pack.js';
import { scanSite } from '../../src/site/scan.js';
import { cp1251, serve, type Route } from './support/fixtures.js';

const SITES_DIR = fileURLToPath(new URL('../fixtures/sites/', import.meta.url));
const GOLDEN = fileURLToPath(new URL('../fixtures/sites-golden.json', import.meta.url));

function listFiles(root: string, rel = ''): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(root, next) : [next];
  });
}

it('indexes every fixture site exactly as the golden file says', { timeout: 120_000 }, async () => {
  const all: Record<string, unknown> = {};
  for (const dir of readdirSync(SITES_DIR).sort()) {
    const legacy = dir.includes('cp1251');
    const server = await serve((origin) => {
      const routes: Record<string, Route> = {};
      for (const file of listFiles(join(SITES_DIR, dir))) {
        const ext = extname(file);
        const text = readFileSync(join(SITES_DIR, dir, file), 'utf8').replaceAll('{{ORIGIN}}', origin);
        const path = file.endsWith('index.html') ? `/${file.slice(0, -'index.html'.length)}` : `/${file}`;
        const body = legacy && ext === '.html' ? Buffer.from(cp1251(text)) : Buffer.from(text, 'utf8');
        const type = ext === '.html' ? (legacy ? 'text/html' : 'text/html; charset=utf-8') : ext === '.xml' ? 'application/xml' : 'text/plain';
        routes[path] = { type, body };
      }
      return routes;
    });
    try {
      const startUrl = `${server.origin}/`;
      const scan = await scanSite(startUrl, { allowPrivateNetworks: true });
      const pack = buildSitePack({ url: startUrl, useSitemap: scan.sitemapFound, platform: scan.platform });
      const source = pack.knowledge.sources[0];
      if (source?.type !== 'crawler') throw new Error('no crawler');
      const ctx = {
        config: { ...pack.knowledge, manualDir: join(tmpdir(), 'minoru-no-manual') },
        classifier: new UrlClassifier(pack.knowledge.sourceTypes, pack.knowledge.exclude, pack.knowledge.defaultSourceType),
      };
      for (const absoluteUrls of [false, true]) {
        const result = await crawlSite({ ...source, startUrl, delayMs: 0, allowPrivateNetworks: true, absoluteUrls }, ctx);
        all[`${dir}${absoluteUrls ? ' (absoluteUrls)' : ''}`] = JSON.parse(JSON.stringify(result).replaceAll(server.origin, 'ORIGIN').replaceAll(server.origin.replace('http://', ''), 'HOST'));
      }
    } finally {
      await server.close();
    }
  }
  // Writing the golden file is an explicit step: a missing file must fail, not compare the run with itself.
  if (process.env.W5_UPDATE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(all, null, 2)}
`);
  expect(existsSync(GOLDEN), `${GOLDEN} is missing; generate it with W5_UPDATE_GOLDEN=1 and review it`).toBe(true);
  expect(all).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')));
});
