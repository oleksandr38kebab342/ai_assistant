import { describe, expect, it } from 'vitest';
import { crawlSite } from './support/loaders.js';
import { cp1251, crawlerSource, loaderContext, serve } from './support/fixtures.js';

/** A legacy Ukrainian page: ASCII markup around windows-1251 title and body bytes. */
const legacyPage = (title: string, text: string, charsetMeta = ''): Buffer =>
  Buffer.concat([
    Buffer.from(`<html lang="uk"><head>${charsetMeta}<title>`, 'latin1'),
    Buffer.from(cp1251(title)),
    Buffer.from('</title></head><body><main><p>', 'latin1'),
    Buffer.from(cp1251(text)),
    Buffer.from('</p></main></body></html>', 'latin1'),
  ]);

const BODY = 'Про нас: ми працюємо з 1990 року і маємо філії в багатьох містах України.';

describe('crawler decodes legacy pages', () => {
  it('reads a windows-1251 page by the charset in its Content-Type header', async () => {
    const server = await serve(() => ({
      '/': { type: 'text/html; charset=windows-1251', body: legacyPage('Про нас', BODY) },
    }));
    try {
      const result = await crawlSite(crawlerSource(`${server.origin}/`, { maxPages: 1 }), loaderContext());
      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({ title: 'Про нас' });
      expect(result.documents[0]!.content).toContain('Про нас');
      expect(result.documents[0]!.content).toContain('працюємо з 1990 року');
    } finally {
      await server.close();
    }
  });

  it('reads a windows-1251 page by its <meta charset> when the header says nothing', async () => {
    const server = await serve(() => ({
      '/': { type: 'text/html', body: legacyPage('Про нас', BODY, '<meta charset="windows-1251">') },
    }));
    try {
      const result = await crawlSite(crawlerSource(`${server.origin}/`, { maxPages: 1 }), loaderContext());
      expect(result.documents[0]).toMatchObject({ title: 'Про нас' });
      expect(result.documents[0]!.content).toContain('маємо філії');
    } finally {
      await server.close();
    }
  });
});
