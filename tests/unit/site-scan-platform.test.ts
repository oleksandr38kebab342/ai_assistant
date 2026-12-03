import { afterEach, describe, expect, it } from 'vitest';
import { outboundDefaults } from '../../src/http/outbound.js';
import { scanSite } from '../../src/site/scan.js';
import { outboundSnapshot, publicResolve } from './support/fixtures.js';

const realOutbound = outboundSnapshot();

/** Serves one start page for every URL except the sitemap, which is missing. Every name resolves to a public address. */
function stubSite(html: string, headers: Record<string, string> = {}): void {
  outboundDefaults.resolve = publicResolve;
  outboundDefaults.transport = async (url: string) => {
    if (url.endsWith('/sitemap.xml')) return new Response('not found', { status: 404 });
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html', ...headers } });
  };
}

afterEach(() => {
  Object.assign(outboundDefaults, realOutbound);
});

const text = 'Our university trains engineers, economists and lawyers, and every programme has a practical part.';

describe('scanSite platform and app shells (step C.5)', () => {
  it('reports the platform of the start page, from its markup and its headers', async () => {
    stubSite('<html><head><title>Demo</title></head><body><main><p>' + text + '</p></main></body></html>', {
      'x-generator': 'Drupal 10',
    });
    const result = await scanSite('https://example.com/');
    expect(result.platform).toBe('drupal');
    expect(result.appShell).toBeUndefined();
    expect(result.warnings.some((w) => w.includes('app shell'))).toBe(false);
  });

  it('reports unknown when no marker matches', async () => {
    stubSite('<html><head><title>Demo</title></head><body><main><p>' + text + '</p></main></body></html>');
    expect((await scanSite('https://example.com/')).platform).toBe('unknown');
  });

  it('warns that the text is rendered in the browser for an empty React shell', async () => {
    stubSite('<html><head><title>Demo</title></head><body><div id="root"></div><script src="/static/app.js"></script></body></html>');
    const result = await scanSite('https://example.com/');
    expect(result.appShell).toBe('react');
    expect(result.platform).toBe('unknown');
    const warning = result.warnings.find((w) => w.includes('app shell'));
    expect(warning).toBe(
      'The start page is a JavaScript app shell (react): its text is rendered in the browser, so the crawler will find almost nothing. ' +
        'Serve pre-rendered HTML (SSR/SSG), or add the content as files or manual records.',
    );
  });

  it('says the text was recovered from embedded data for a Next.js page that ships its prose', async () => {
    const data = { props: { pageProps: { title: 'Про нас', body: text } } };
    stubSite(
      '<html><head><title>Demo</title></head><body><div id="__next"></div>' +
        `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`,
    );
    const result = await scanSite('https://example.com/');
    expect(result.appShell).toBe('next');
    expect(result.platform).toBe('next');
    const warning = result.warnings.find((w) => w.includes('app shell'));
    expect(warning).toContain('JavaScript app shell (next)');
    expect(warning).toContain('recovered from embedded page data and may be incomplete');
    expect(warning).not.toContain('rendered in the browser');
  });
});
