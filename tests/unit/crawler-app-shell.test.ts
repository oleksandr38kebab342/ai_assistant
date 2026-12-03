import { describe, expect, it } from 'vitest';
import { crawlSite } from './support/loaders.js';
import { crawlerSource, loaderContext, serve } from './support/fixtures.js';

const shell = '<html><head><title>Демо</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
const text = (links: string[] = []) =>
  '<html><head><title>Про нас</title></head><body><main>' +
  '<p>Ми працюємо з 1990 року і маємо філії в багатьох містах України.</p>' +
  links.map((href) => `<a href="${href}">посилання</a>`).join('') +
  '</main></body></html>';

const APP_SHELL_WARNING = /crawler: \d+ of \d+ pages are JavaScript app shells with no server-rendered text/;

/** Loader context with the default 80-character minimum, so an empty shell is skipped as in production. */
function productionContext() {
  const ctx = loaderContext();
  return { ...ctx, config: { ...ctx.config, minContentChars: 80 } };
}

describe('crawler warns about client-rendered sites (step C.6)', () => {
  it('warns when most of the pages are app shells with no text', async () => {
    // Home page with text and two shells: 2 of 3 HTML pages are shells.
    const server = await serve(() => ({
      '/': { body: text(['/a', '/b']) },
      '/a': { body: shell },
      '/b': { body: shell },
    }));
    try {
      const result = await crawlSite(crawlerSource(`${server.origin}/`, { maxPages: 10 }), productionContext());
      expect(result.warnings).toContain(
        'crawler: 2 of 3 pages are JavaScript app shells with no server-rendered text ' +
          '(their text is rendered in the browser and is missing from the index)',
      );
      expect(result.warnings.some((w) => APP_SHELL_WARNING.test(w))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('stays silent when only a minority of the pages are shells', async () => {
    const server = await serve(() => ({
      '/': { body: text(['/a', '/b', '/c']) },
      '/a': { body: text() },
      '/b': { body: text() },
      '/c': { body: shell },
    }));
    try {
      const result = await crawlSite(crawlerSource(`${server.origin}/`, { maxPages: 10 }), productionContext());
      expect(result.documents.length).toBeGreaterThan(0);
      expect(result.warnings.some((w) => APP_SHELL_WARNING.test(w))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
