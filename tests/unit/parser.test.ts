import { describe, expect, it } from 'vitest';
import { parseHtml } from '../../src/knowledge/parser.js';
import type { HtmlConfig } from '../../src/config/knowledge.js';

const config: HtmlConfig = {
  contentSelectors: ['main', 'body'],
  titleSelectors: ['h1.page-title', 'title'],
  titleStripPatterns: [' - Minoru$'],
  removeSelectors: ['header', 'nav', 'footer', 'script', 'style', 'button', 'form', '.breadcrumbs', '.cookie-banner', 'img'], cardSelectors: [],
};

const html = `<!DOCTYPE html>
<html lang="uk-UA">
<head>
  <title>Англійська B2 - Minoru</title>
  <link rel="canonical" href="https://minoru.example/courses/b2/">
  <meta itemprop="datePublished" content="2026-09-01T10:00:00+00:00">
  <style>.x { color: red }</style>
</head>
<body>
  <header><nav><a href="/">Головна</a><a href="/courses">Меню курсів</a></nav></header>
  <div class="cookie-banner">Ми використовуємо cookie <button>OK</button></div>
  <section role="navigation"><h1 class="page-title">Англійська B2</h1></section>
  <ul class="breadcrumbs"><li>Головна</li><li>Курси</li></ul>
  <main>
    <h2>Опис курсу</h2>
    <p>Курс призначений&nbsp;для   дорослих.<br>Заняття двічі на тиждень.</p>
    <div>Текст прямо в div без абзацу</div>
    <h5 style="text-align: justify">Це звичайне речення, оформлене як заголовок.</h5>
    <img src="/banner.jpg" alt="Банер">
    <ul>
      <li><h5>Онлайн-формат</h5></li>
      <li>Групи до <strong>8</strong> осіб</li>
    </ul>
    <table>
      <tr><th>Рівень</th><th>Ціна</th></tr>
      <tr><td>B2</td><td>2500 грн</td></tr>
    </table>
    <script>console.log('tracking')</script>
    <p>Комп’ютерний клас</p>
  </main>
  <footer>© Minoru, всі права захищено</footer>
</body>
</html>`;

describe('parseHtml', () => {
  // A whole section of the site kept its text only in data-caption, on links that removeSelectors
  // strips as chrome, so those pages reached the index with zero content.
  it('keeps gallery captions, which is where some pages hold all their text', () => {
    const html = `<html><body><main>
      <div class="flex-container">
        <a class="lightbox" href="/i.jpg" data-caption="&lt;div class='h3'&gt;Голова профбюро: Обрадович Іван&lt;/div&gt;">фото</a>
        <a class="lightbox" href="/j.jpg" data-caption="Заступниця голови: Народова Оксана">фото</a>
      </div>
    </main></body></html>`;
    const parsed = parseHtml(html, {
      contentSelectors: ['main'], titleSelectors: ['h1'], titleStripPatterns: [], removeSelectors: ['a.lightbox'], cardSelectors: [],
    });
    expect(parsed.content).toContain('Голова профбюро: Обрадович Іван');
    expect(parsed.content).toContain('Заступниця голови: Народова Оксана');
    // The caption is escaped markup, so its tags must not leak into the text.
    expect(parsed.content).not.toContain('<div');
    expect(parsed.content).not.toContain('h3');
  });

  // A name and its role used to be separate paragraphs; a chunk could end between them, and the
  // model then answered "who chairs the council" with someone listed as an ordinary member.
  it('renders a person card as one line, name first', () => {
    const html = `<html><body><main><h2>Склад ради</h2>
      <div class="team-member"><img src="a.jpg" alt="x"><div>
        <strong>Ангельський Олег В'ячеславович</strong><div>Голова ради</div><div></div><div>доктор фіз.-мат. наук</div>
      </div><ul><li><a href="mailto:o.angelsky@chnu.edu.ua">o.angelsky@chnu.edu.ua</a></li><li>+38 (0372) 54-71-73</li></ul></div>
      <div class="team-member"><div><strong>Фалінська Тетяна Іллівна</strong><div>Член ради</div></div></div>
    </main></body></html>`;
    const parsed = parseHtml(html, {
      contentSelectors: ['main'], titleSelectors: ['h1'], titleStripPatterns: [], removeSelectors: ['img'], cardSelectors: ['.team-member'],
    });
    expect(parsed.content).toContain("Ангельський Олег В'ячеславович — Голова ради; доктор фіз.-мат. наук; o.angelsky@chnu.edu.ua; +38 (0372) 54-71-73");
    expect(parsed.content).toContain('Фалінська Тетяна Іллівна — Член ради');
  });

  it('leaves a page without captions untouched', () => {
    const html = '<html><body><main><p>Звичайний текст сторінки без галереї.</p></main></body></html>';
    const parsed = parseHtml(html, {
      contentSelectors: ['main'], titleSelectors: ['h1'], titleStripPatterns: [], removeSelectors: ['a.lightbox'], cardSelectors: [],
    });
    expect(parsed.content).toBe('Звичайний текст сторінки без галереї.');
  });

  const parsed = parseHtml(html, config);

  it('extracts metadata', () => {
    expect(parsed.title).toBe('Англійська B2');
    expect(parsed.language).toBe('uk');
    expect(parsed.canonicalUrl).toBe('https://minoru.example/courses/b2/');
    expect(parsed.publishedAt).toBe('2026-09-01T10:00:00.000Z');
  });

  it('removes menus, footer, banners, scripts and styles', () => {
    for (const noise of ['Меню курсів', 'cookie', 'OK', 'Головна', '©', 'console.log', 'color: red', 'Банер']) {
      expect(parsed.content).not.toContain(noise);
    }
  });

  it('keeps structure: headings, paragraphs, lists, tables', () => {
    expect(parsed.content).toContain('## Опис курсу');
    expect(parsed.content).toContain('Курс призначений для дорослих.\nЗаняття двічі на тиждень.');
    expect(parsed.content).toContain('Текст прямо в div без абзацу');
    expect(parsed.content).toContain('- Онлайн-формат\n- Групи до 8 осіб');
    expect(parsed.content).toContain('Рівень | Ціна\nB2 | 2500 грн');
  });

  it('treats sentence-like headings as paragraphs', () => {
    expect(parsed.content).toContain('\nЦе звичайне речення, оформлене як заголовок.');
    expect(parsed.content).not.toMatch(/#+ Це звичайне речення/);
  });

  it('normalizes whitespace and apostrophes', () => {
    expect(parsed.content).toContain("Комп'ютерний клас");
    expect(parsed.content).not.toMatch(/ {2,}/);
  });

  it('turns hub pages made only of headings into text', () => {
    const hub = parseHtml('<main><a href="/a"><h2>Вартість (бакалаврат)</h2></a><div><h2>Вартість (магістратура)</h2></div></main>', config);
    expect(hub.content).toBe('Вартість (бакалаврат)\n\nВартість (магістратура)');
  });
});
