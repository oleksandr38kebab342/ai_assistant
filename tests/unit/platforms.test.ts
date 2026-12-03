import { describe, expect, it } from 'vitest';
import { detectPlatform } from '../../src/site/platforms.js';

/** A page with the given markup inside a minimal document. */
function page(head: string, body = '<main><p>Текст сторінки</p></main>'): string {
  return `<!doctype html><html><head><title>Demo</title>${head}</head><body>${body}</body></html>`;
}

describe('detectPlatform (step C.1)', () => {
  it('recognises WordPress from its asset paths', () => {
    expect(detectPlatform(page('<link rel="stylesheet" href="/wp-content/themes/x/style.css">'))).toBe('wordpress');
    expect(detectPlatform(page('<script src="/wp-includes/js/jquery.js"></script>'))).toBe('wordpress');
    expect(detectPlatform(page('<link rel="https://api.w.org/" href="/wp-json/">'))).toBe('wordpress');
  });

  it('recognises WordPress from its generator tag, whatever the attribute order', () => {
    expect(detectPlatform(page('<meta name="generator" content="WordPress 6.4.2">'))).toBe('wordpress');
    expect(detectPlatform(page('<meta content="WordPress 6.4.2" name="generator">'))).toBe('wordpress');
  });

  it('keeps WordPress ahead of Next.js when a WordPress page also loads a React app', () => {
    const html = page('<script src="/wp-content/plugins/x/app.js"></script><script src="/_next/static/chunks/a.js"></script>');
    expect(detectPlatform(html)).toBe('wordpress');
  });

  it('recognises Umbraco from its path, generator, header or ASP.NET media links', () => {
    expect(detectPlatform(page('<a href="/umbraco/">admin</a>'))).toBe('umbraco');
    expect(detectPlatform(page('<meta name="generator" content="Umbraco">'))).toBe('umbraco');
    expect(detectPlatform(page(''), { 'X-Umbraco-Version': '10.4' })).toBe('umbraco');
    expect(detectPlatform(page(''), new Headers({ 'x-umbraco-build': '1' }))).toBe('umbraco');
    const media = '<img src="/media/1234/logo.png?rnd=133000000000">';
    expect(detectPlatform(page(media + '<input type="hidden" name="__VIEWSTATE" value="x">'))).toBe('umbraco');
    expect(detectPlatform(page(media, ''), { 'X-Powered-By': 'ASP.NET' })).toBe('umbraco');
  });

  it('does not take an ordinary image with a query string for Umbraco without ASP.NET markers', () => {
    expect(detectPlatform(page('<img src="/media/1234/logo.png?rnd=133000000000">'))).toBe('unknown');
  });

  it('recognises Drupal from its generator, header, files path or data attributes', () => {
    expect(detectPlatform(page('<meta name="Generator" content="Drupal 10 (https://www.drupal.org)">'))).toBe('drupal');
    expect(detectPlatform(page(''), { 'x-generator': 'Drupal 10' })).toBe('drupal');
    expect(detectPlatform(page('<img src="/sites/default/files/a.jpg">'))).toBe('drupal');
    expect(detectPlatform(page('<div data-drupal-selector="edit-body">'))).toBe('drupal');
    expect(detectPlatform(page('<script type="application/json" data-drupal-selector="drupal-settings-json">'))).toBe('drupal');
  });

  it('recognises Joomla from its generator or component paths', () => {
    expect(detectPlatform(page('<meta name="generator" content="Joomla! - Open Source Content Management">'))).toBe('joomla');
    expect(detectPlatform(page('<link href="/components/com_content/assets/css/site.css">'))).toBe('joomla');
    expect(detectPlatform(page('<a href="/index.php?option=com_users&view=login">Вхід</a>'))).toBe('joomla');
    expect(detectPlatform(page('<script src="/media/jui/js/jquery.min.js"></script>'))).toBe('joomla');
  });

  it('recognises Tilda from its CDN and record markup', () => {
    expect(detectPlatform(page('<link href="https://static.tildacdn.com/css/tilda-grid.css">'))).toBe('tilda');
    expect(detectPlatform(page('<div class="t-records" id="allrecords">'))).toBe('tilda');
    expect(detectPlatform(page('<form data-tilda-formskey="abc">'))).toBe('tilda');
  });

  it('recognises Wix from its media CDN, generator or request header', () => {
    expect(detectPlatform(page('<img src="https://static.wixstatic.com/media/a.jpg">'))).toBe('wix');
    expect(detectPlatform(page('<meta name="generator" content="Wix.com Website Builder">'))).toBe('wix');
    expect(detectPlatform(page(''), { 'X-Wix-Request-Id': '123' })).toBe('wix');
  });

  it('recognises Next.js from its data script, chunk path or mount point', () => {
    expect(detectPlatform(page('<script id="__NEXT_DATA__" type="application/json">{}</script>'))).toBe('next');
    expect(detectPlatform(page('<script src="/_next/static/chunks/main.js"></script>'))).toBe('next');
    expect(detectPlatform(page('<div id="__next"></div>'))).toBe('next');
  });

  it('recognises Nuxt from its state, chunk path or mount point', () => {
    expect(detectPlatform(page('<script>window.__NUXT__={}</script>'))).toBe('nuxt');
    expect(detectPlatform(page('<script type="application/json" id="__NUXT_DATA__">[]</script>'))).toBe('nuxt');
    expect(detectPlatform(page('<script src="/_nuxt/entry.js"></script>'))).toBe('nuxt');
    expect(detectPlatform(page('<div id="__nuxt"></div>'))).toBe('nuxt');
  });

  it('recognises a static site generator from its generator tag', () => {
    expect(detectPlatform(page('<meta name="generator" content="Hugo 0.120.0">'))).toBe('static');
    expect(detectPlatform(page('<meta name="generator" content="Jekyll v4.3.2">'))).toBe('static');
    expect(detectPlatform(page('<meta name="generator" content="Docusaurus v3.0.0">'))).toBe('static');
  });

  it('reports unknown for a page with no marker', () => {
    expect(detectPlatform(page('<link rel="stylesheet" href="/site.css">'))).toBe('unknown');
    expect(detectPlatform(page(''))).toBe('unknown');
  });

  it('reads header names case-insensitively from a plain record', () => {
    expect(detectPlatform(page(''), { 'X-GENERATOR': 'Drupal 9' })).toBe('drupal');
    expect(detectPlatform(page(''), {})).toBe('unknown');
  });
});

describe('detectPlatform does not take other sites for this one', () => {
  it('ignores a link or image from another WordPress site', () => {
    const html = page('', '<main><p>Наш партнер</p><img src="https://other.example/wp-content/uploads/a.jpg"></main>');
    expect(detectPlatform(html, undefined, 'clinic.example')).toBe('unknown');
    expect(detectPlatform(page('<link href="https://clinic.example/wp-content/themes/x.css">'), undefined, 'clinic.example')).toBe('wordpress');
  });

  it('ignores "wix.com" and "/wp-content/" in the page text', () => {
    expect(detectPlatform(page('', '<main><p>Раніше сайт був на wix.com, тепер у /wp-content/ нічого немає</p></main>'))).toBe('unknown');
  });
});
