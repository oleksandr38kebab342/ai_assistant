import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { crawlSite } from './support/loaders.js';
import type { KnowledgeDocument, LoadResult, SourceType } from '../../src/knowledge/types.js';
import { buildSitePack } from '../../src/site/pack.js';
import type { Platform } from '../../src/site/platforms.js';
import { scanSite, type ScanResult } from '../../src/site/scan.js';
import { cp1251, serve, type Route, type TestServer } from './support/fixtures.js';

const SITES_DIR = fileURLToPath(new URL('../fixtures/sites/', import.meta.url));

interface PageCase {
  /** Site-relative path, as the crawler stores it. */
  path: string;
  title: string;
  lang: string;
  /** Text that must be in the page's content: the distinctive sentence first, then table or link text. */
  text: string[];
  sourceType?: SourceType;
}

interface SiteCase {
  dir: string;
  platform: Platform;
  sitemap: boolean;
  /** Chrome strings in the page's language: menu, footer, cookie bar and platform widgets. */
  markers: string[];
  /** Pages the scan shows as app shells: no text in the HTML, so nothing is indexed. */
  appShell?: 'next' | 'nuxt' | 'react';
  pages: PageCase[];
  /** Paths the crawler fetches but the pack excludes. */
  excludedPaths?: string[];
  /** The fixture is written in UTF-8; the test encodes its HTML as windows-1251 bytes. */
  legacy?: boolean;
  /** Content-Type per served path, for a header the markup does not carry. */
  contentTypes?: Record<string, string>;
}

const SITES: SiteCase[] = [
  {
    dir: 'wordpress',
    platform: 'wordpress',
    sitemap: true,
    markers: [
      'МЕНЮ-ПУНКТ', 'ПІДВАЛ-ТЕКСТ', 'КУКІ-ТЕКСТ', 'ПЕРЕЙТИ-ДО-ВМІСТУ', 'ПОДІЛИТИСЯ-БЛОК',
      "ПОВ'ЯЗАНІ-ЗАПИСИ", 'КОМЕНТАРІ-ФОРМА', 'ВІДЖЕТ-ОСТАННЄ', 'НАВІГАЦІЯ-ПОСТІВ',
    ],
    pages: [
      {
        path: '/',
        title: 'Ласкаво просимо',
        lang: 'uk',
        text: ['Ліцей Сонячний готує учнів до зовнішнього незалежного оцінювання та вступу до університетів вже понад двадцять років.'],
      },
      {
        path: '/pro-nas/',
        title: 'Про ліцей',
        lang: 'uk',
        text: ['Заснований у 1998 році, ліцей має сучасні лабораторії фізики, хімії та інформатики для кожного класу.'],
      },
      {
        path: '/kontakty/',
        title: 'Контакти',
        lang: 'uk',
        text: ["Приймальна комісія працює щодня з понеділка по п'ятницю, телефон для довідок 044 555 01 02."],
        sourceType: 'contact',
      },
      {
        path: '/2026/03/vidkryty-den/',
        title: 'Відкритий день 2026',
        lang: 'uk',
        text: ["У суботу, 14 березня, ліцей відчинить двері для батьків і майбутніх першокласників з дев'ятої до другої."],
        sourceType: 'news',
      },
    ],
  },
  {
    dir: 'umbraco',
    platform: 'umbraco',
    sitemap: true,
    markers: ['MENU-ITEM', 'FOOTER-TEXT', 'COOKIE-TEXT', 'BREADCRUMB', 'PRINT-THIS-PAGE'],
    pages: [
      {
        path: '/',
        title: 'Welcome',
        lang: 'en',
        text: ["Riverside Council keeps the town's parks, roads and libraries running and publishes all of its decisions online."],
      },
      {
        path: '/services/',
        title: 'Our services',
        lang: 'en',
        text: ['Residents can report potholes, request a bin collection or apply for a parking permit without visiting the town hall.'],
      },
      {
        path: '/contact/',
        title: 'Contact us',
        lang: 'en',
        text: ['Our contact centre answers calls from eight in the morning until six in the evening on every weekday of the year.'],
        sourceType: 'contact',
      },
    ],
  },
  {
    dir: 'drupal',
    platform: 'drupal',
    sitemap: true,
    markers: ['МЕНЮ-ПУНКТ', 'ПІДВАЛ-ТЕКСТ', 'КУКІ-ТЕКСТ', 'ВКЛАДКА-ПЕРЕГЛЯД', 'КОНТЕКСТНЕ-МЕНЮ', 'САЙДБАР-БЛОК', 'ПЕРЕЙТИ-ДО-ВМІСТУ'],
    excludedPaths: ['/user/login/'],
    pages: [
      {
        path: '/',
        title: 'Головна',
        lang: 'uk',
        text: ["Громада Зелений Гай об'єднує три села та понад чотири тисячі мешканців, які разом дбають про парки й дороги."],
      },
      {
        path: '/pro-gromadu/',
        title: 'Про громаду',
        lang: 'uk',
        text: ['Виконавчий комітет засідає щочетверга о десятій годині, а всі протоколи публікуються у вільному доступі.'],
      },
      {
        path: '/novyny/zapusk-programy/',
        title: 'Запуск програми підтримки фермерів',
        lang: 'uk',
        text: ['У квітні відкривається нова програма підтримки молодих фермерів, заявки приймаються до кінця місяця.'],
        sourceType: 'news',
      },
    ],
  },
  {
    dir: 'joomla',
    platform: 'joomla',
    sitemap: true,
    markers: ['MENU-ITEM', 'FOOTER-TEXT', 'COOKIE-TEXT', 'SYSTEM-MESSAGE', 'MODULE-LATEST', 'BREADCRUMB'],
    pages: [
      {
        path: '/',
        title: 'Welcome',
        lang: 'en',
        text: ['Harbor Library lends books, audiobooks and board games to every resident of the district, and membership is free.'],
      },
      {
        path: '/about-us/',
        title: 'About us',
        lang: 'en',
        text: ['The library was founded in 1952 in a former schoolhouse and moved to its current building in 2011.'],
      },
      {
        path: '/news/library-open-day/',
        title: 'Library open day',
        lang: 'en',
        text: ["On Saturday the library opens its doors from nine in the morning, with guided tours and a children's reading hour."],
        sourceType: 'news',
      },
    ],
  },
  {
    dir: 'tilda',
    platform: 'tilda',
    sitemap: true,
    markers: ['МЕНЮ-ПУНКТ', 'ПІДВАЛ-ТЕКСТ', 'КУКІ-ТЕКСТ'],
    pages: [
      {
        path: '/',
        title: 'Головна',
        lang: 'uk',
        text: ['Студія Лунар створює освітлення для театрів, галерей і магазинів, від першого ескізу до фінальної перевірки сцени.'],
      },
      {
        path: '/pro-nas/',
        title: 'Про нас',
        lang: 'uk',
        text: ['Студію заснували два інженери у 2009 році, зараз у команді працюють чотирнадцять фахівців у трьох країнах.'],
      },
      {
        path: '/poslugy/',
        title: 'Послуги',
        lang: 'uk',
        text: ['Ми проводимо аудит світла, виготовляємо нестандартні світильники та налаштовуємо програми для подій до двох тисяч гостей.'],
      },
    ],
  },
  {
    dir: 'wix',
    platform: 'wix',
    sitemap: true,
    markers: ['MENU-ITEM', 'FOOTER-TEXT', 'COOKIE-TEXT'],
    pages: [
      {
        path: '/',
        title: 'Home',
        lang: 'en',
        text: ['Lumen Studio designs lighting for theatres, galleries and shops, from the first sketch to the final focus check.'],
      },
      {
        path: '/services/',
        title: 'Services',
        lang: 'en',
        text: ['Our team offers lighting audits, custom fixtures and on-site programming for events of up to two thousand guests.'],
      },
      {
        path: '/about/',
        title: 'About',
        lang: 'en',
        text: ['Founded by two engineers in 2009, the studio now employs fourteen people and works across three countries.'],
      },
    ],
  },
  {
    dir: 'hugo',
    platform: 'static',
    sitemap: true,
    markers: ['MENU-ITEM', 'FOOTER-TEXT', 'COOKIE-TEXT'],
    pages: [
      {
        path: '/',
        title: 'Welcome',
        lang: 'en',
        text: ['These notes collect practical guides for building small static websites with the Hugo generator and free hosting.'],
      },
      {
        path: '/about/',
        title: 'About this site',
        lang: 'en',
        text: ['The author writes about open source tooling and keeps every article in plain Markdown files under version control.'],
      },
      {
        path: '/news/release-2026/',
        title: 'Release 2026 notes',
        lang: 'en',
        text: ['Release 2026 adds a faster image pipeline, a new search index and an updated theme for mobile reading.'],
        sourceType: 'news',
      },
      {
        path: '/guides/install/',
        title: 'Install the tools',
        lang: 'en',
        text: ['Download the single binary, put it on your path and check the version before creating the first site.'],
      },
    ],
  },
  {
    dir: 'next-ssr',
    platform: 'next',
    sitemap: true,
    markers: ['МЕНЮ-ПУНКТ', 'ПІДВАЛ-ТЕКСТ'],
    pages: [
      {
        path: '/',
        title: 'Курси',
        lang: 'uk',
        text: ['Курси Next-школи тривають від шести тижнів і поєднують відеоуроки з практичними проєктами під наглядом наставника.'],
      },
      {
        path: '/pro-nas/',
        title: 'Про нас',
        lang: 'uk',
        text: ['Команда викладачів працює в галузі розробки понад десять років і щороку оновлює програму навчання.'],
      },
      {
        path: '/novyny/vidkrytti-kursy/',
        title: 'Набір на весняну групу',
        lang: 'uk',
        text: ["Набір на весняну групу відкрито до п'ятнадцятого квітня, місць обмаль, тож реєструйтеся заздалегідь."],
        sourceType: 'news',
      },
    ],
  },
  {
    // Client-rendered: the server sends an empty #__next, the prose only in __NEXT_DATA__.
    dir: 'next-csr',
    platform: 'next',
    sitemap: true,
    markers: [],
    appShell: 'next',
    pages: [
      {
        path: '/',
        title: 'Home',
        lang: 'en',
        text: ['Northwind Notes is a client-rendered demo for a small team that tracks shipments, invoices and warehouse stock in one place.'],
      },
      {
        path: '/about/',
        title: 'About',
        lang: 'en',
        text: ['The team has built inventory software for regional distributors since 2015 and supports every customer by phone and chat.'],
      },
      {
        path: '/news/new-platform/',
        title: 'New platform release',
        lang: 'en',
        text: ['The new platform release lets warehouse staff scan pallets with a phone camera and sync the counts within seconds.'],
        sourceType: 'news',
      },
    ],
  },
  {
    dir: 'react-spa',
    platform: 'unknown',
    sitemap: true,
    markers: [],
    appShell: 'react',
    pages: [],
  },
  {
    dir: 'nuxt-shell',
    platform: 'nuxt',
    sitemap: true,
    markers: [],
    appShell: 'nuxt',
    pages: [],
  },
  {
    dir: 'legacy-cp1251',
    platform: 'unknown',
    sitemap: false,
    markers: ['МЕНЮ-ПУНКТ', 'ПІДВАЛ-ТЕКСТ'],
    legacy: true,
    // The start page declares its charset in <meta http-equiv>; this page only in the header.
    contentTypes: { '/pro-nas/': 'text/html; charset=windows-1251' },
    pages: [
      {
        path: '/',
        title: 'Головна',
        lang: 'uk',
        text: ['Сільська рада відкрила новий центр надання адміністративних послуг, де можна отримати довідки без черги.'],
      },
      {
        path: '/pro-nas/',
        title: 'Про нас',
        lang: 'uk',
        text: ['Громада налічує близько трьох тисяч мешканців, а бюджет щороку затверджується на відкритій сесії ради.'],
      },
      {
        path: '/kontakty/',
        title: 'Контакти',
        lang: 'uk',
        text: ["Прийом громадян у секретаря ради відбувається щосереди з дев'ятої до шістнадцятої години."],
        sourceType: 'contact',
      },
    ],
  },
  {
    dir: 'plain-tables',
    platform: 'unknown',
    sitemap: false,
    markers: ['MENU-ITEM', 'FOOTER-TEXT', 'COOKIE-TEXT'],
    pages: [
      {
        path: '/',
        title: 'Welcome',
        lang: 'en',
        text: [
          'Harbor Academy offers evening courses in languages, accounting and digital design for adults who work full time.',
          'Applications for the autumn term open on the first of August and close two weeks before classes start.',
          'Apply online',
        ],
      },
      {
        path: '/fees/',
        title: 'Fees 2026/2027',
        lang: 'en',
        text: [
          'Fees are set once a year by the board and include textbooks for first-year students but not laboratory materials.',
          'Tuition fees for 2026/2027',
          'Programme | Fee per year',
          'Bachelor in Computing | 4200 EUR',
        ],
      },
      {
        path: '/news/open-day/',
        title: 'Open day',
        lang: 'en',
        text: ['The academy opens its doors for a free open day on the twelfth of September, with taster classes every hour.'],
        sourceType: 'news',
      },
    ],
  },
];

const CONTENT_SITES = SITES.filter((site) => site.pages.length > 0);
const SHELL_SITES = SITES.filter((site) => site.pages.length === 0);

function siteNamed(dir: string): SiteCase {
  const site = SITES.find((s) => s.dir === dir);
  if (!site) throw new Error(`no site case named ${dir}`);
  return site;
}

/** Every file under a fixture folder, as paths with "/" separators. */
function listFiles(root: string, rel = ''): string[] {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(root, next) : [next];
  });
}

function contentType(site: SiteCase, path: string, ext: string): string {
  const override = site.contentTypes?.[path];
  if (override) return override;
  if (ext === '.html') return site.legacy ? 'text/html' : 'text/html; charset=utf-8';
  if (ext === '.xml') return 'application/xml; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

/**
 * Routes of a fixture folder. index.html is served at its folder path too. {{ORIGIN}} becomes the
 * test server's address, so sitemaps can name pages on it. Legacy HTML is encoded to windows-1251
 * here, the way a real legacy server would send it.
 */
function routesFor(site: SiteCase, origin: string): Record<string, Route> {
  const root = join(SITES_DIR, site.dir);
  const routes: Record<string, Route> = {};
  for (const file of listFiles(root)) {
    const ext = extname(file);
    const text = readFileSync(join(root, file), 'utf8').replaceAll('{{ORIGIN}}', origin);
    const path = file.endsWith('index.html') ? `/${file.slice(0, -'index.html'.length)}` : `/${file}`;
    const body = site.legacy && ext === '.html' ? Buffer.from(cp1251(text)) : Buffer.from(text, 'utf8');
    routes[path] = { type: contentType(site, path, ext), body };
  }
  return routes;
}

interface SiteRun {
  scan: ScanResult;
  result: LoadResult;
}

const servers: TestServer[] = [];
const runs = new Map<string, Promise<SiteRun>>();

/** Scan, pack and crawl of one fixture site, run once per site and shared by its tests. */
function runSite(site: SiteCase): Promise<SiteRun> {
  let run = runs.get(site.dir);
  if (!run) {
    run = indexSite(site);
    runs.set(site.dir, run);
  }
  return run;
}

async function indexSite(site: SiteCase): Promise<SiteRun> {
  const server = await serve((origin) => routesFor(site, origin));
  servers.push(server);
  const startUrl = `${server.origin}/`;
  // The fixture server is on 127.0.0.1: the scan is allowed private networks, as the crawl below is.
  const scan = await scanSite(startUrl, { allowPrivateNetworks: true });
  const pack = buildSitePack({ url: startUrl, useSitemap: scan.sitemapFound, platform: scan.platform });
  const source = pack.knowledge.sources[0];
  if (source?.type !== 'crawler') throw new Error(`${site.dir}: the site pack has no crawler source`);
  const ctx = {
    config: { ...pack.knowledge, manualDir: join(tmpdir(), 'minoru-no-manual') },
    classifier: new UrlClassifier(pack.knowledge.sourceTypes, pack.knowledge.exclude, pack.knowledge.defaultSourceType),
  };
  // The pack keeps a politeness delay for real sites; the in-process server does not need one. The server is
  // on 127.0.0.1, so the crawl is allowed private networks (the pack itself never sets this).
  const result = await crawlSite({ ...source, startUrl, delayMs: 0, allowPrivateNetworks: true }, ctx);
  return { scan, result };
}

function docAt(documents: KnowledgeDocument[], path: string): KnowledgeDocument {
  const doc = documents.find((d) => d.url === path);
  if (!doc) throw new Error(`no document for ${path}; indexed: ${documents.map((d) => d.url).join(', ')}`);
  return doc;
}

function byPath<T>(pages: PageCase[], value: (doc: KnowledgeDocument) => T, docs: KnowledgeDocument[]): Record<string, T> {
  return Object.fromEntries(pages.map((page) => [page.path, value(docAt(docs, page.path))]));
}

afterAll(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe.each(CONTENT_SITES)('$dir', (site) => {
  it('detects the platform and whether the site has a sitemap', async () => {
    const { scan } = await runSite(site);
    expect({ platform: scan.platform, sitemapFound: scan.sitemapFound }).toEqual({
      platform: site.platform,
      sitemapFound: site.sitemap,
    });
  });

  it('indexes each page as one document, and nothing else', async () => {
    const { result } = await runSite(site);
    expect(result.documents).toHaveLength(site.pages.length);
    expect(result.documents.map((d) => d.url).sort()).toEqual(site.pages.map((p) => p.path).sort());
  });

  it('keeps the text of each page', async () => {
    const { result } = await runSite(site);
    for (const page of site.pages) {
      const doc = docAt(result.documents, page.path);
      for (const snippet of page.text) {
        expect(doc.content, `${page.path} lacks "${snippet}"`).toContain(snippet);
      }
    }
  });

  it.skipIf(site.markers.length === 0)('drops the menu, footer, cookie bar and widgets', async () => {
    const { result } = await runSite(site);
    for (const page of site.pages) {
      const doc = docAt(result.documents, page.path);
      expect(
        site.markers.filter((marker) => doc.content.includes(marker)),
        `${page.path} still has chrome`,
      ).toEqual([]);
    }
  });

  it('takes titles from the page, not from the logo or the site name, and they differ', async () => {
    const { result } = await runSite(site);
    const titles = byPath(site.pages, (doc) => doc.title, result.documents);
    expect(titles).toEqual(Object.fromEntries(site.pages.map((p) => [p.path, p.title])));
    expect(new Set(Object.values(titles)).size).toBe(site.pages.length);
  });

  it('takes the language from the html lang attribute', async () => {
    const { result } = await runSite(site);
    expect(byPath(site.pages, (doc) => doc.language, result.documents)).toEqual(
      Object.fromEntries(site.pages.map((p) => [p.path, p.lang])),
    );
  });

  if (site.pages.some((p) => p.sourceType)) {
    it('gives news and contact pages their type from the URL rules', async () => {
      const { result } = await runSite(site);
      const typed = site.pages.filter((p) => p.sourceType);
      expect(byPath(typed, (doc) => doc.source_type, result.documents)).toEqual(
        Object.fromEntries(typed.map((p) => [p.path, p.sourceType])),
      );
    });
  }

  it('crawls without fetch errors, skips only the excluded pages, and is not incomplete', async () => {
    const { result } = await runSite(site);
    expect(result.skipped.filter((s) => /HTTP|fetch error/.test(s.reason))).toEqual([]);
    expect(result.skipped.filter((s) => s.reason !== 'excluded by config')).toEqual([]);
    expect(result.skipped.filter((s) => s.reason === 'excluded by config').map((s) => new URL(s.source).pathname)).toEqual(
      site.excludedPaths ?? [],
    );
    expect(result.incomplete).toEqual([]);
  });
});

describe.each(SHELL_SITES)('$dir (client-rendered shell)', (site) => {
  it('the scan finds the shell and warns that its text is rendered in the browser', async () => {
    const { scan } = await runSite(site);
    expect(scan.platform).toBe(site.platform);
    expect(scan.appShell).toBe(site.appShell);
    expect(scan.warnings).toContain(
      `The start page is a JavaScript app shell (${site.appShell}): its text is rendered in the browser, so the crawler will find almost nothing. ` +
        'Serve pre-rendered HTML (SSR/SSG), or add the content as files or manual records.',
    );
  });

  it('the crawl warns about the shell pages and indexes none of them', async () => {
    const { result } = await runSite(site);
    expect(result.warnings).toContain(
      'crawler: 3 of 3 pages are JavaScript app shells with no server-rendered text ' +
        '(their text is rendered in the browser and is missing from the index)',
    );
    expect(result.documents).toEqual([]);
    expect(result.skipped).toHaveLength(3);
    expect(result.skipped.every((s) => s.reason.startsWith('too little content'))).toBe(true);
  });
});

describe('Next.js client-rendered page recovers its text from __NEXT_DATA__', () => {
  const site = siteNamed('next-csr');

  it('the scan says the text was recovered and may be incomplete, not that it is missing', async () => {
    const { scan } = await runSite(site);
    expect(scan.appShell).toBe('next');
    expect(scan.warnings).toContain(
      'The start page is a JavaScript app shell (next): its text was recovered from embedded page data and may be incomplete.',
    );
  });

  it('the crawl indexes the recovered text and does not count the pages as shells', async () => {
    const { result } = await runSite(site);
    expect(result.documents).toHaveLength(3);
    expect(result.warnings.some((w) => /JavaScript app shells/.test(w))).toBe(false);
  });
});

describe('legacy windows-1251 site', () => {
  const site = siteNamed('legacy-cp1251');

  it('reads the start page with the charset of its meta http-equiv declaration', async () => {
    const { scan } = await runSite(site);
    expect(scan.title).toBe('Головна');
  });

  it('decodes every indexed title and text without U+FFFD replacement characters', async () => {
    const { result } = await runSite(site);
    expect(result.documents.length).toBeGreaterThan(0);
    for (const doc of result.documents) {
      expect(doc.title, doc.url).not.toContain('�');
      expect(doc.content, doc.url).not.toContain('�');
    }
  });
});

describe('plain page with a layout table and a data table', () => {
  const site = siteNamed('plain-tables');

  it('a layout table is read as prose: its link and paragraph appear once', async () => {
    const { result } = await runSite(site);
    const home = docAt(result.documents, '/').content;
    expect(home.split('Apply online').length - 1).toBe(1);
    expect(home.split('Applications for the autumn term').length - 1).toBe(1);
  });

  it('a data table keeps its caption and has one "a | b" line per row', async () => {
    const { result } = await runSite(site);
    const fees = docAt(result.documents, '/fees/').content;
    expect(fees).toContain('Tuition fees for 2026/2027');
    expect(fees).toContain('Programme | Fee per year');
    expect(fees).toContain('Bachelor in Computing | 4200 EUR');
    expect(fees).toContain('Diploma in Accounting | 3100 EUR');
  });
});
