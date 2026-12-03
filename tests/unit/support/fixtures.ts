import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentsConfigSchema, type IndexingConfig } from '../../../src/config/knowledge.js';
import { UrlClassifier } from '../../../src/knowledge/classifier.js';
import { outboundDefaults, type Resolver } from '../../../src/http/outbound.js';
import { crawlSite } from './loaders.js';

/** A byte-level stand-in for a legacy Cyrillic page: Cyrillic letters only, plus the Ukrainian extras. */
const CP1251_EXTRA: Record<string, number> = {
  Ё: 0xa8, ё: 0xb8, Є: 0xaa, є: 0xba, І: 0xb2, і: 0xb3, Ї: 0xaf, ї: 0xbf, Ґ: 0xa5, ґ: 0xb4,
};

/** Encodes text as windows-1251 bytes, independent of the decoder under test. */
export function cp1251(text: string): Uint8Array {
  return Uint8Array.from([...text], (ch) => {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) return code;
    if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0;
    const byte = CP1251_EXTRA[ch];
    if (byte === undefined) throw new Error(`no windows-1251 byte for ${ch}`);
    return byte;
  });
}

export interface Route {
  status?: number;
  type?: string;
  headers?: Record<string, string>;
  body: Buffer | string;
}

export interface TestServer {
  /** Origin of the server, e.g. http://127.0.0.1:41234. */
  origin: string;
  /** Request paths in the order they arrived. */
  requests: string[];
  close(): Promise<void>;
}

/**
 * An in-process HTTP server on a random port, so crawler tests never reach the internet. The routes
 * are built after the port is known, so sitemap bodies can name absolute URLs on this server.
 */
export async function serve(build: (origin: string) => Record<string, Route>): Promise<TestServer> {
  const requests: string[] = [];
  let routes: Record<string, Route> = {};
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    requests.push(path);
    const route = routes[path];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(route.status ?? 200, { 'content-type': route.type ?? 'text/html', ...route.headers });
    res.end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  routes = build(origin);
  return {
    origin,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

/** Loader context with no config-driven exclusions, the same as the other loader tests use. */
export function loaderContext(): Parameters<typeof crawlSite>[1] {
  const config = {
    defaultLanguage: 'uk',
    minContentChars: 20,
    sources: [],
    html: { contentSelectors: ['body'], titleSelectors: ['title'], titleStripPatterns: [], removeSelectors: [], cardSelectors: [] },
    documents: documentsConfigSchema.parse({}),
    exclude: [],
    sourceTypes: [],
    sectionTypes: [],
    hubPages: [],
    manualDir: join(tmpdir(), 'minoru-no-manual'),
    defaultSourceType: 'page',
  } satisfies IndexingConfig;
  return { config, classifier: new UrlClassifier([], [], 'page') };
}

/**
 * A crawler source for a server started by serve(); pages are fetched with no delay. The server is on
 * 127.0.0.1, so the source is allowed private networks, the way an administrator configures a local site.
 */
export function crawlerSource(startUrl: string, overrides: Partial<Parameters<typeof crawlSite>[0]> = {}): Parameters<typeof crawlSite>[0] {
  return {
    type: 'crawler',
    enabled: true,
    startUrl,
    startUrls: [],
    absoluteUrls: false,
    followLinks: true,
    allowedHosts: [],
    useSitemap: false,
    maxPages: 10,
    delayMs: 0,
    timeoutMs: 5000,
    userAgent: 'test',
    allowPrivateNetworks: true,
    ...overrides,
  };
}

/** Every name resolves to a public address: the outbound client's resolver for tests that fake the network. */
export const publicResolve: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

/** The outbound client's defaults as they were before a test replaced them; restore with Object.assign. */
export const outboundSnapshot = (): typeof outboundDefaults => ({ ...outboundDefaults });
