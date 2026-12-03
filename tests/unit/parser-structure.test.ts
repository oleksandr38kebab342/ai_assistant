import { describe, expect, it } from 'vitest';
import { parseHtml } from '../../src/knowledge/parser.js';
import type { HtmlConfig } from '../../src/config/knowledge.js';

const baseConfig: HtmlConfig = {
  contentSelectors: ['main', 'body'],
  titleSelectors: ['h1', "meta[property='og:title']", 'title'],
  titleStripPatterns: [],
  removeSelectors: [],
  cardSelectors: [],
};

function parse(html: string, overrides: Partial<HtmlConfig> = {}): ReturnType<typeof parseHtml> {
  return parseHtml(html, { ...baseConfig, ...overrides });
}

function page(body: string, head = ''): string {
  return `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
}

describe('layout and data tables', () => {
  it('walks a layout table as ordinary blocks and keeps its link once', () => {
    const parsed = parse(
      page('<main><table role="presentation"><tr><td><p>Перший блок з <a href="/kurs">посиланням</a> всередині</p></td><td>Другий блок</td></tr></table></main>'),
    );
    expect(parsed.content).toBe('Перший блок з посиланням всередині\n\nДругий блок');
    expect(parsed.content).not.toContain(' | ');
    expect(parsed.links).toContainEqual({ href: '/kurs', text: 'посиланням' });
  });

  it('keeps headings inside layout table cells as headings', () => {
    const parsed = parse(page('<main><table><tr><td><h2>Розділ</h2><p>Текст розділу.</p></td></tr></table></main>'));
    expect(parsed.content).toBe('## Розділ\n\nТекст розділу.');
  });

  it('treats a table with a nested table as layout and renders each inner row once', () => {
    const parsed = parse(
      page(
        '<main><table><tr><td><table><tr><th>Рівень</th><th>Ціна</th></tr><tr><td>B2</td><td>2500 грн</td></tr></table></td></tr></table></main>',
      ),
    );
    expect(parsed.content.split('Рівень | Ціна').length - 1).toBe(1);
    expect(parsed.content.split('B2 | 2500 грн').length - 1).toBe(1);
  });

  it('renders a caption as a paragraph before the rows, and keeps links inside data cells', () => {
    const parsed = parse(
      page(
        '<main><table><caption>Ціни 2026</caption><tr><th>Рівень</th><th>Деталі</th></tr>' +
          '<tr><td>B2</td><td><a href="/b2">Детальніше</a></td></tr></table></main>',
      ),
    );
    const caption = parsed.content.indexOf('Ціни 2026');
    const header = parsed.content.indexOf('Рівень | Деталі');
    expect(caption).toBeGreaterThanOrEqual(0);
    expect(caption).toBeLessThan(header);
    expect(parsed.content).toContain('B2 | Детальніше');
    expect(parsed.links).toContainEqual({ href: '/b2', text: 'Детальніше' });
  });

  it('treats a table with a cell over 300 characters as layout', () => {
    const long = 'Текст абзацу. '.repeat(30);
    const parsed = parse(page(`<main><table><tr><td>${long}</td><td>Права колонка</td></tr></table></main>`));
    expect(parsed.content).not.toContain(' | ');
    expect(parsed.content.split('\n\n')).toContain('Права колонка');
  });

  it('treats role=none as layout even for a grid of short cells', () => {
    const parsed = parse(page('<main><table role="none"><tr><td>A</td><td>B</td></tr></table></main>'));
    expect(parsed.content).toBe('A\n\nB');
  });
});

describe('content root without <main>', () => {
  it('takes the main text block and drops header, cookie notice, breadcrumbs and footer', () => {
    const parsed = parse(
      page(`
        <header><a href="/">Головна</a><a href="/about">Про нас</a></header>
        <div class="cookie-consent">Ми використовуємо cookie <button>Гаразд</button></div>
        <div class="breadcrumb"><a href="/">Головна</a> / Про нас</div>
        <div id="content-area"><h2>Наша історія</h2>
          <p>Університет заснували 1990 року як навчальний заклад для місцевої громади.</p>
          <p>Сьогодні тут навчаються понад тисяча студентів на різних факультетах.</p></div>
        <footer>© 2026, всі права захищено</footer>`),
    );
    expect(parsed.content).toContain('## Наша історія');
    expect(parsed.content).toContain('Університет заснували 1990 року');
    for (const noise of ['Головна', 'Про нас', 'cookie', 'Гаразд', '©']) {
      expect(parsed.content).not.toContain(noise);
    }
  });

  it('prefers a known content element that has enough text over the body', () => {
    const long = 'Цей абзац є основним текстом сторінки. '.repeat(6);
    const parsed = parse(
      page(
        `<div class="sidebar"><p>Короткий блок меню.</p></div>` +
          `<div class="entry-content"><p>${long}</p></div>` +
          '<div><p>Ще текст поза блоком.</p></div>',
      ),
    );
    expect(parsed.content).toContain('Цей абзац є основним текстом сторінки.');
    expect(parsed.content).not.toContain('Короткий блок меню.');
    expect(parsed.content).not.toContain('Ще текст поза блоком.');
  });

  it('keeps a menu-classed wrapper that holds most of the page text', () => {
    const text = 'Це весь текст сторінки, загорнутий в обгортку з назвою menu, яка насправді є контентом. '.repeat(3);
    const parsed = parse(page(`<div class="site-menu-wrap"><p>${text}</p></div>`));
    expect(parsed.content).toContain('Це весь текст сторінки');
  });

  // The crawler follows PDF links found in the content; a link beside the text block must survive.
  it('keeps a link that sits beside the dominant paragraph', () => {
    const text = 'Програма підготовки охоплює теоретичні курси та практичні заняття протягом семестру.';
    const parsed = parse(page(`<main><p>${text}</p><a href="/self-assessment.pdf">Самоаналіз</a></main>`), {
      contentSelectors: ['body'],
    });
    expect(parsed.content).toContain(text);
    expect(parsed.links).toContainEqual({ href: '/self-assessment.pdf', text: 'Самоаналіз' });
  });

  it('descends into the column that holds most of the text', () => {
    const parsed = parse(
      page(
        '<div class="wrap"><div class="row"><div class="col-main">' +
          '<p>Перший абзац основної колонки з достатньою кількістю тексту для вибору.</p>' +
          '<p>Другий абзац основної колонки, який теж належить до статті.</p>' +
          '</div><div class="col-side"><p>Коротко.</p></div></div></div>',
      ),
    );
    expect(parsed.content).toContain('Перший абзац основної колонки');
    expect(parsed.content).not.toContain('Коротко.');
  });
});

describe('titles', () => {
  it('skips a logo heading in the header and drops the site name from <title>', () => {
    const html = `<html lang="en"><head><title>About us | Umbraco Demo</title>
      <meta property="og:site_name" content="Umbraco Demo"></head><body>
      <header><div class="logo"><a href="/"><img src="logo.png" alt="Umbraco Demo"></a>
        <h1><a href="/">Umbraco Demo</a></h1></div>
        <nav><a href="/">Home</a> <a href="/about">About</a></nav></header>
      <div class="cookie-consent">We use cookies</div>
      <div class="breadcrumb">Home / About</div>
      <div id="content-area"><p>We are a small company founded in 1990 that builds tools for local schools.</p>
        <p>Our team works from one office in the city center and everyone is welcome.</p></div>
      <footer>Copyright 2026</footer></body></html>`;
    const parsed = parse(html);
    expect(parsed.title).toBe('About us');
    expect(parsed.content).toContain('We are a small company founded in 1990');
    for (const noise of ['Home', 'cookies', 'Copyright', 'Umbraco Demo']) {
      expect(parsed.content).not.toContain(noise);
    }
  });

  it('splits a title on a strong separator when no site name is known', () => {
    expect(parse(page('', '<title>Ціни | Школа мистецтв</title>'), { titleSelectors: ['title'] }).title).toBe('Ціни');
  });

  it('keeps a title with a weak " - " separator intact when no site name matches', () => {
    expect(parse(page('', '<title>Ціни - Школа мистецтв</title>'), { titleSelectors: ['title'] }).title).toBe(
      'Ціни - Школа мистецтв',
    );
  });

  it('drops a leading site name taken from og:site_name', () => {
    const head = '<meta property="og:site_name" content="Demo School"><title>Demo School | Про нас</title>';
    expect(parse(page('', head), { titleSelectors: ['title'] }).title).toBe('Про нас');
  });

  it('uses a logo heading only when no other title candidate exists', () => {
    expect(parse(page('<header><h1>Лише заголовок</h1></header>'), { titleSelectors: ['h1'] }).title).toBe(
      'Лише заголовок',
    );
  });

  it('skips an h1 equal to the site name when another candidate exists', () => {
    const head = '<meta property="og:site_name" content="Demo"><title>Про нас | Demo</title>';
    expect(parse(page('<h1>Demo</h1>', head)).title).toBe('Про нас');
  });
});

describe('language fallback', () => {
  it('reads content-language when html[lang] is missing', () => {
    expect(parse('<html><head><meta http-equiv="content-language" content="ru"></head><body></body></html>').language).toBe(
      'ru',
    );
  });

  it('reads og:locale when neither html[lang] nor content-language is set', () => {
    expect(parse('<html><head><meta property="og:locale" content="uk_UA"></head><body></body></html>').language).toBe('uk');
  });

  it('prefers html[lang] over og:locale', () => {
    expect(
      parse('<html lang="en-US"><head><meta property="og:locale" content="uk_UA"></head><body></body></html>').language,
    ).toBe('en');
  });
});

describe('pageType', () => {
  const jsonLd = (data: unknown): string =>
    `<script type="application/ld+json">${JSON.stringify(data)}</script>`;

  it.each([
    ['NewsArticle', 'news'],
    ['BlogPosting', 'news'],
    ['SocialEvent', 'news'],
    ['ContactPage', 'contact'],
    ['FAQPage', 'faq'],
    ['Course', 'course'],
  ])('maps JSON-LD @type %s to %s', (type, expected) => {
    expect(parse(page(jsonLd({ '@context': 'https://schema.org', '@type': type }))).pageType).toBe(expected);
  });

  it('finds the type inside @graph and in an array of types', () => {
    const graph = jsonLd({ '@graph': [{ '@type': 'WebSite' }, { '@type': 'ContactPage' }] });
    expect(parse(page(graph)).pageType).toBe('contact');
    expect(parse(page(jsonLd({ '@type': ['Thing', 'FAQPage'] }))).pageType).toBe('faq');
  });

  it('does not map product pages and ignores invalid JSON-LD', () => {
    expect(parse(page(jsonLd({ '@type': 'Product' }))).pageType).toBeUndefined();
    expect(parse(page('<script type="application/ld+json">{ not json</script>')).pageType).toBeUndefined();
  });

  it('maps a microdata itemtype', () => {
    expect(parse(page('<div itemscope itemtype="https://schema.org/NewsArticle"><h2>Заголовок</h2></div>')).pageType).toBe(
      'news',
    );
  });

  it('maps og:type event to news and ignores other og types', () => {
    expect(parse(page('', '<meta property="og:type" content="event">')).pageType).toBe('news');
    expect(parse(page('', '<meta property="og:type" content="website">')).pageType).toBeUndefined();
  });
});

describe('app shells', () => {
  it('recovers prose from __NEXT_DATA__ pageProps, skipping identifiers, links and media', () => {
    const data = {
      props: {
        pageProps: {
          id: '42',
          slug: 'novyna-pro-konkurs',
          body: 'Кафедра оголошує конкурс на посаду асистента з вересня.',
          image: 'https://cdn.example/a.jpg',
          href: '/novyny/konkurs/',
          nested: { summary: "Документи приймаються до п'ятнадцятого числа.", locale: 'uk' },
        },
      },
    };
    const html = page(
      `<div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`,
      '<title>Новини</title>',
    );
    const parsed = parse(html);
    expect(parsed.appShell).toBe('next');
    expect(parsed.content).toContain('Кафедра оголошує конкурс на посаду асистента');
    expect(parsed.content).toContain("Документи приймаються до п'ятнадцятого числа.");
    for (const leak of ['novyna-pro-konkurs', 'cdn.example', '/novyny/', '42']) {
      expect(parsed.content).not.toContain(leak);
    }
    expect(parsed.title).toBe('Новини');
  });

  it('recovers prose from a devalue-style __NUXT_DATA__ array', () => {
    const data = JSON.stringify(['Нова сторінка', 'Лабораторія проводить вимірювання для студентів щотижня, а результати публікуються в кінці семестру.', 2]);
    const parsed = parse(page(`<div id="__nuxt"></div><script id="__NUXT_DATA__" type="application/json">${data}</script>`));
    expect(parsed.appShell).toBe('nuxt');
    expect(parsed.content).toContain('Лабораторія проводить вимірювання для студентів щотижня, а результати публікуються в кінці семестру.');
  });

  it('marks an empty #root as a React app shell and takes the title from <title>', () => {
    const parsed = parse(page('<div id="root"></div><script src="/app.js"></script>', '<title>Панель</title>'));
    expect(parsed.appShell).toBe('react');
    expect(parsed.title).toBe('Панель');
    expect(parsed.content).toBe('');
  });

  it('marks an empty #app as a Vue app shell', () => {
    expect(parse(page('<div id="app"></div>')).appShell).toBe('vue');
  });

  it('gives no appShell to a mount point that already has enough server-rendered text', () => {
    const text = 'Сервер віддав повний текст сторінки разом із розміткою, тож браузер нічого не домальовує. ';
    expect(parse(page(`<div id="root"><p>${text}</p></div>`)).appShell).toBeUndefined();
  });

  it('gives no appShell to an ordinary page', () => {
    expect(parse(page('<p>Звичайна сторінка з текстом.</p>')).appShell).toBeUndefined();
  });
});

// Regression tests for the review of the no-<main> heuristics, table rules and title rules.
describe('review regressions: chrome tokens and safety net', () => {
  // BUG-1: substring selectors ([class*=widget]) wiped Elementor pages to an empty string.
  it('keeps Elementor widgets and shareholder or imprint blocks, which are not chrome', () => {
    const parsed = parse(
      page(
        '<div class="elementor-widget elementor-widget-text-editor"><p>Ласкаво просимо до нашого навчального центру для дорослих.</p></div>' +
          '<div class="shareholders-info"><p>Загальні збори акціонерів відбудуться в березні наступного року.</p></div>' +
          '<div class="imprint-block"><p>Видавець: навчальний центр, адреса та контакти для листування.</p></div>',
      ),
    );
    expect(parsed.content).toContain('Ласкаво просимо до нашого навчального центру');
    expect(parsed.content).toContain('Загальні збори акціонерів');
    expect(parsed.content).toContain('Видавець: навчальний центр');
  });

  it('strips chrome named by whole words in class or id tokens (cookie-notice, site-sidebar, main_menu)', () => {
    const parsed = parse(
      page(
        '<div class="cookie-notice">Ми використовуємо файли cookie.</div>' +
          '<div class="site-sidebar">Новини сайту в бічній колонці.</div>' +
          '<div class="main_menu">Пункт меню один.</div>' +
          '<div><p>Основний текст сторінки про програму навчання та умови вступу до центру.</p></div>',
      ),
    );
    expect(parsed.content).toContain('Основний текст сторінки');
    for (const chrome of ['файли cookie', 'Новини сайту', 'Пункт меню']) {
      expect(parsed.content).not.toContain(chrome);
    }
  });

  // Safety net: when chrome stripping would leave under 30% of the text, the full body is used.
  it('falls back to the unstripped body when stripping would leave under 30% of the text', () => {
    const sidebarText = 'Бічна колонка з великою кількістю тексту, який насправді є статтею. '.repeat(5);
    const parsed = parse(
      page(
        `<div class="sidebar"><p>${sidebarText}</p></div>` +
          `<div class="cookie-notice"><p>${sidebarText}</p></div>` +
          '<div><p>Короткий вступ.</p></div>',
      ),
    );
    expect(parsed.content).toContain('Бічна колонка з великою кількістю тексту');
    expect(parsed.content).toContain('Короткий вступ.');
  });

  it('strips a widget-area token as a whole token', () => {
    const parsed = parse(
      page(
        '<div><p>Головний текст статті про курси, розклад занять і вартість навчання в центрі.</p>' +
          '<div class="widget-area"><p>Рекламний блок збоку.</p></div></div>' +
          '<div class="other"><p>Ще один абзац тексту з описом програми та переліком дисциплін.</p></div>',
      ),
    );
    expect(parsed.content).toContain('Головний текст статті');
    expect(parsed.content).not.toContain('Рекламний блок збоку');
  });
});

describe('review regressions: content candidates and descent', () => {
  // BUG-2/3: a candidate must hold most of the stripped page's text, not just 200 characters.
  it('does not pick #content when it is only half of the page text', () => {
    const a = 'Перший великий розділ сторінки з описом програм навчання і вимогами до вступників. '.repeat(3);
    const b = 'Другий великий розділ сторінки з інформацією про контакти, оплату і умови проживання. '.repeat(3);
    const parsed = parse(page(`<div id="content"><p>${a}</p></div><div class="info"><p>${b}</p></div>`));
    expect(parsed.content).toContain('Перший великий розділ');
    expect(parsed.content).toContain('Другий великий розділ');
  });

  it('removes an aside.widget-area that sits inside the content block before picking it', () => {
    const text = 'Основний текст сторінки, який має бути збережений разом з усіма абзацами статті. '.repeat(4);
    const parsed = parse(
      page(`<div id="content"><p>${text}</p><aside class="widget-area"><p>Бічний віджет з рекламою.</p></aside></div>`),
    );
    expect(parsed.content).toContain('Основний текст сторінки');
    expect(parsed.content).not.toContain('Бічний віджет');
  });

  // BUG-4: the descent must not step into chrome (a header holding one paragraph).
  it('never descends into a header that holds a paragraph', () => {
    const headerText = 'Шапка сайту з великим абзацом вітання для відвідувачів, який є частиною сторінки. '.repeat(3);
    const parsed = parse(page(`<header><div><p>${headerText}</p></div></header><div><p>Коротко.</p></div>`));
    expect(parsed.content).toContain('Коротко.');
  });
});

describe('review regressions: data tables with paragraph cells', () => {
  // REG-5: one paragraph per cell is a value, not prose; a header row keeps it a data table.
  it('renders a data table whose cells each hold one paragraph as one row per table row', () => {
    const parsed = parse(
      page(
        '<main><table><tr><th>Послуга</th><th>Ціна</th></tr>' +
          '<tr><td><p>Консультація</p></td><td><p>500 грн</p></td></tr></table></main>',
      ),
    );
    expect(parsed.content).toContain('Консультація | 500 грн');
    expect(parsed.content).not.toContain('Консультація\n\n');
  });

  it('keeps an h3 inside a cell of a header-row table as part of one row', () => {
    const parsed = parse(
      page(
        '<main><table><tr><th>Послуга</th><th>Опис</th></tr>' +
          '<tr><td><h3>Заголовок</h3></td><td>Текст</td></tr></table></main>',
      ),
    );
    expect(parsed.content).toContain('Заголовок | Текст');
    expect(parsed.content.split('Заголовок | Текст').length - 1).toBe(1);
    expect(parsed.content).not.toMatch(/^#+ Заголовок/m);
  });
});

describe('review regressions: site names in titles', () => {
  // RISK-7/BUG-6: a leading site name followed by a dash is a WordPress tagline, not a separator.
  it('keeps the full title when a leading site name is followed by an en dash', () => {
    const head = '<meta property="og:site_name" content="Clinic"><title>Clinic – Just another WordPress site</title>';
    expect(parse(page('', head), { titleSelectors: ['title'] }).title).toBe('Clinic – Just another WordPress site');
  });

  it('removes a site name in the middle of a title', () => {
    const head = '<meta property="og:site_name" content="Site"><title>News :: Site :: Section</title>';
    expect(parse(page('', head), { titleSelectors: ['title'] }).title).toBe('News :: Section');
  });

  it('removes every segment equal to a site name, at any position', () => {
    const head = '<meta property="og:site_name" content="Site"><title>Site | Новини | Site</title>';
    expect(parse(page('', head), { titleSelectors: ['title'] }).title).toBe('Новини');
  });

  // RISK-8: a logo inside the content is a partner logo, so its alt is not a site name.
  it('ignores a logo inside main when it would act as a site name', () => {
    const html = page(
      '<main><div class="logo"><img src="p.png" alt="Partner Corp"></div><p>Про партнерську програму.</p></main>',
      '<title>Наш партнер - Partner Corp</title>',
    );
    expect(parse(html, { titleSelectors: ['title'] }).title).toBe('Наш партнер - Partner Corp');
  });

  it('uses a logo in the header as a site name hint', () => {
    const html = page(
      '<header><div class="logo"><img src="l.png" alt="Partner Corp"></div></header><main><p>Текст сторінки.</p></main>',
      '<title>Наш партнер - Partner Corp</title>',
    );
    expect(parse(html, { titleSelectors: ['title'] }).title).toBe('Наш партнер');
  });
});

describe('review regressions: performance', () => {
  // PERF-9: the link-free lengths are computed once, so deep nesting is not O(depth * size).
  it('parses 600 nested widget levels in well under 2 s and keeps the innermost text', () => {
    let inner = '<p>Найглибший абзац тексту на сторінці.</p>';
    for (let level = 0; level < 600; level++) {
      inner = `<div class="widget-${level}">${inner}<p>Сусідній абзац рівня ${level}.</p></div>`;
    }
    const started = performance.now();
    const parsed = parse(page(inner));
    const elapsed = performance.now() - started;
    expect(parsed.content).toContain('Найглибший абзац тексту на сторінці.');
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('untagged link menus on pages without <main>', () => {
  const prose = '<p>Сільська рада відкрила новий центр надання адміністративних послуг, де можна отримати довідки без черги.</p>'.repeat(3);

  it('drops a table row of links that is a small part of the page', () => {
    const parsed = parse(page(`<table><tr><td><a href="/">МЕНЮ-1</a> | <a href="/a/">МЕНЮ-2</a> | <a href="/b/">МЕНЮ-3</a></td></tr></table>${prose}`));
    expect(parsed.content).not.toContain('МЕНЮ');
    expect(parsed.content).toContain('Сільська рада');
  });

  it('keeps a paragraph that is one link, such as a form to download', () => {
    const parsed = parse(page(`${prose}<p><a href="/forma.pdf">Завантажити бланк заяви</a></p>`));
    expect(parsed.content).toContain('Завантажити бланк заяви');
    expect(parsed.links.map((l) => l.href)).toContain('/forma.pdf');
  });

  it('keeps a page that is only a list of documents', () => {
    const items = Array.from({ length: 6 }, (_, i) => `<li><a href="/d${i}.pdf">Положення про порядок номер ${i}</a></li>`).join('');
    const parsed = parse(page(`<h2>Документи</h2><ul>${items}</ul>`));
    expect(parsed.links).toHaveLength(6);
    expect(parsed.content).toContain('Положення про порядок номер 5');
  });
});

describe('data tables pasted from Word', () => {
  it('keeps a grid of more than three rows as rows even when cells hold several paragraphs', () => {
    const row = (n: number) => `<tr><td><p>Галузь ${n}</p><p>знань</p></td><td><p>Спеціальність ${n}</p></td><td>${n}</td></tr>`;
    const parsed = parse(page(`<main><table>${[1, 2, 3, 4].map(row).join('')}</table></main>`));
    expect(parsed.content).toContain('Галузь 1 знань | Спеціальність 1 | 1');
    expect(parsed.content).toContain('Галузь 4 знань | Спеціальність 4 | 4');
  });
});

describe('listings and document lists without <main>', () => {
  it('a listing of <article> cards keeps every card', () => {
    const card = (n: number) => `<article><h2>Новина ${n}</h2><p>Короткий опис новини номер ${n} для перевірки списку.</p></article>`;
    const parsed = parse(page(`<header><a href="/">Лого</a></header>${[1, 2, 3].map(card).join('')}`), { contentSelectors: ['article', 'body'] });
    for (const n of [1, 2, 3]) expect(parsed.content).toContain(`Короткий опис новини номер ${n}`);
  });

  it('keeps a bare list of PDF links after a long article', () => {
    const prose = '<p>Звіт про діяльність установи за рік містить усі основні показники та висновки комісії.</p>'.repeat(15);
    const list = '<ul><li><a href="/docs/zvit-2025.pdf">Звіт 2025</a></li><li><a href="/docs/zvit-2024.pdf">Звіт 2024</a></li><li><a href="/docs/plan.docx">План</a></li></ul>';
    const parsed = parse(page(`${prose}${list}`));
    expect(parsed.content).toContain('Звіт 2025');
    expect(parsed.links.map((l) => l.href)).toContain('/docs/zvit-2025.pdf');
  });
});
