# Схеми розгортання асистента

Документ описує, як підключити асистента до сайтів, які не є одним монолітом на одному домені:
headless CMS, фронт і API на різних доменах, кілька піддоменів, роботу за reverse proxy у підшляху,
кілька сайтів на одному хості або одному Qdrant. Для кожної схеми: що налаштувати і що лишається
обмеженням. Ключі env описано в `docs/CONFIG.md`, приклади в `.env.example`.

## Складники, від яких залежить схема

| Що | Де налаштовується | Примітка |
|---|---|---|
| Екземпляр | `INSTANCE_ID` у env, інакше `id` з `site.config.json` | Від нього залежать колекція Qdrant і cookie адмінки |
| Колекція Qdrant | `QDRANT_COLLECTION` у env, інакше `<instance id>_knowledge` | Сервер і `knowledge:*` CLI обчислюють ім'я однаково (`resolveCollectionName`) |
| Cookie адмінки | обчислюється: `assistant_session_<instance id>`, `Path=<BASE_PATH або />` | Дві адмінки на одному хості більше не розлогінюють одна одну |
| Browser origins | `CORS_ORIGINS` у env, інакше `widget.allowedOrigins` з site pack | Точні origin або `https://*.site.com`; голий `*` ігнорується з попередженням у лозі |
| Префікс шляху | `BASE_PATH` (`/assistant`) | Сервер приймає запити і з префіксом, і без нього |
| API для віджета | `data-api` на тегу `<script>`, інакше URL самого скрипта без `/widget.js` | `https://site.com/assistant/widget.js` → API `https://site.com/assistant` |
| API для сторінок `/admin`, `/asystent`, `/setup` | обчислюється зі шляху сторінки в браузері | Нічого налаштовувати не треба |

## 1. Same-origin через reverse proxy (рекомендовано)

Сайт і API на одному домені: проксі передає `/api/ai/*`, `/widget.js`, `/admin`, `/api/admin/*`,
`/api/auth/*` (і за потреби `/asystent`, `/setup`, `/api/setup/*`) на `http://127.0.0.1:8787`.
CORS не потрібен: браузер не надсилає запити на чужий origin.

nginx:

```nginx
location ~ ^/(api/ai|api/admin|api/auth|widget\.js|admin$|asystent$) {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;          # стрімінг відповіді /api/ai/chat/stream
}
```

IIS + ARR: правило URL Rewrite з тим самим шаблоном і дією Rewrite на
`http://127.0.0.1:8787/{R:0}`; у ARR увімкнути Proxy, `preserveHostHeader` = true
(`appcmd set config -section:system.webServer/proxy -preserveHostHeader:true /commit:apphost`),
вимкнути буферизацію відповіді (`responseBufferLimit="0"`) для стрімінгу.

Налаштувати в `.env`:
- `TRUST_PROXY=true` (або адресу проксі), інакше ліміт запитів стає спільним для всіх відвідувачів;
- `COOKIE_SECURE=true`, якщо сайт на HTTPS.

На сторінці сайту: `<script src="/widget.js" defer></script>`.

Обмеження: вхід в адмінку порівнює `Origin` з `Host` (`src/auth/routes.ts`), тому проксі має
зберігати `Host`. Без `preserveHostHeader` у IIS вхід відповідає 403 «Bad origin».

## 2. Віджет на іншому домені (CDN, `api.site.com`), мікрофронтенди

Сайт на `https://site.com`, API на `https://api.site.com`, віджет підключено з API-хоста або з CDN.

Налаштувати:
- у `site.config.json` → `widget.allowedOrigins` усі origin-и сторінок, де стоїть віджет:
  `["https://site.com", "https://www.site.com", "https://*.site.com"]`. Майстер (`/setup`)
  тепер сам пише сюди адресу сайту і її `www`-двійника; API майстра приймає й власний список
  `allowedOrigins`. `CORS_ORIGINS` у env, якщо заданий, повністю замінює список із site pack;
- `https://*.site.com` пускає будь-який піддомен `site.com` будь-якої глибини з тією самою схемою
  і портом, але не сам `site.com` (його вписують окремо) і не `evilsite.com`;
- на сторінці: `<script src="https://api.site.com/widget.js" defer></script>`. Якщо файл віджета
  лежить не поруч з API (CDN, папка завантажень CMS, `/static/js/widget.js`), обов'язково
  `data-api="https://api.site.com"`: без нього віджет шукатиме API поруч із файлом.

Мікрофронтенди на кількох піддоменах — той самий випадок: усі піддомени в `allowedOrigins`
(точними записами або одним wildcard).

Обмеження:
- адмінка й майстер працюють лише same-origin (cookie `SameSite=Strict`, перевірка `Origin`):
  відкривайте їх за адресою API, а не з сайту;
- wildcard на публічний суфікс (`https://*.com.ua`) схема не відкидає — це відкрило б API всім
  сайтам у зоні. Пишіть лише власний домен;
- перед API на окремому домені однаково потрібен TLS і `TRUST_PROXY`, якщо є балансувальник.

## 3. Підшлях за reverse proxy (`site.com/assistant/`)

Налаштувати:
- `BASE_PATH=/assistant` у `.env`. Сервер знімає префікс із вхідного URL (`rewriteUrl` у
  `src/app.ts`), тому працює однаково, коли проксі передає `/assistant/api/...` як є (IIS ARR за
  замовчуванням) і коли зрізає префікс (nginx з `proxy_pass http://127.0.0.1:8787/;`).
  URL на кшталт `/assistantx/...` не чіпаються;
- cookie адмінки отримує `Path=/assistant`, тож не потрапляє в запити до решти сайту;
- на сторінці: `<script src="/assistant/widget.js" defer></script>` — віджет сам візьме API
  `https://site.com/assistant`;
- адмінка — `https://site.com/assistant/admin`, майстер — `https://site.com/assistant/setup`.
  Сторінки обчислюють адресу API зі свого шляху, тож працюють і без `BASE_PATH`, якщо проксі
  зрізає префікс. `BASE_PATH` усе одно варто задати: він потрібен для `Path` cookie.

nginx:

```nginx
location /assistant/ {
    proxy_pass http://127.0.0.1:8787;   # без слеша в кінці: префікс передається як є
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
}
```

Обмеження: посилання «На сайт» у `asystent.html` веде на `/`, корінь домену, що для підшляху
правильно. Запити з абсолютною формою URL (`GET http://host/assistant/...`) префікс не
знімають; nginx і IIS їх так не надсилають.

## 4. Headless CMS (JSON API замість HTML)

Для Strapi, Contentful, Umbraco Delivery API, WordPress REST, Directus — джерело `json-api` у
`knowledge.config.json` (`src/knowledge/loaders/json-api.ts`). Лише GET, лише в межах origin
адреси `url`; редиректи відкидаються, тож заголовки з токеном не покидають цей origin.
Документи проходять ту саму перевірку на prompt-injection і карантин, що й сторінки crawler-а.

WordPress (пресет `wp-rest`: поля `title.rendered`, `content.rendered` як HTML, `link`,
`modified_gmt`; сторінки `page`/`per_page` до `x-wp-totalpages`):

```json
{ "type": "json-api", "preset": "wp-rest", "url": "https://site.com/wp-json/wp/v2/posts" }
```

Strapi v5 (пресет `strapi`: `data`, `documentId`, `title`, `content`, `pagination[page]`):

```json
{
  "type": "json-api", "preset": "strapi",
  "url": "https://cms.site.com/api/articles",
  "headers": { "Authorization": "env:STRAPI_TOKEN" },
  "query": { "populate": "*" },
  "urlTemplate": "https://site.com/blog/{slug}"
}
```

Для Strapi v4 поля перевизначають з префіксом `attributes.` (`"fields": { "title": "attributes.title", ... }`).
Directus — пресет `directus` (offset/limit).

Umbraco Delivery API (Umbraco 12+) — пресет `umbraco`: `items`, `name`, `route.path`,
`properties.bodyText`, `updateDate`, пагінація `skip`/`take`. Значення rich text редактора
(`{ markup, blocks }`) читається як HTML. Інша назва властивості з текстом — через `fields.text`:

```json
{
  "type": "json-api", "preset": "umbraco",
  "url": "https://cms.site.com/umbraco/delivery/api/v2/content?filter=contentType:article",
  "headers": { "Api-Key": "env:UMBRACO_DELIVERY_KEY", "Accept-Language": "uk-UA" },
  "fields": { "text": ["properties.intro", "properties.bodyText"] },
  "urlTemplate": "https://site.com{route.path}"
}
```

Contentful Content Delivery API — пресет `contentful`: `items`, `sys.id`, `fields.title`,
`fields.body`, `sys.updatedAt`, пагінація `skip`/`limit`. Rich text поле (документ із
`nodeType`) перетворюється на звичайний текст з абзацами. Записи Contentful не мають власної
адреси, тож посилання будуються з `urlTemplate`:

```json
{
  "type": "json-api", "preset": "contentful",
  "url": "https://cdn.contentful.com/spaces/<space>/environments/master/entries?content_type=page&locale=uk-UA",
  "headers": { "Authorization": "env:CONTENTFUL_DELIVERY_TOKEN" },
  "urlTemplate": "https://site.com/{fields.slug}"
}
```

`CONTENTFUL_DELIVERY_TOKEN` у `.env` — разом зі словом `Bearer`: `Bearer <токен>`. Зв'язані
записи (`includes`) не розгортаються: текст має бути в самому записі.

Поля — шляхи через крапку з числовими індексами (`blocks.0.body`); `text` може бути списком.
Відносне значення `fields.url` розв'язується від адреси CMS, тому коли CMS віддає лише шлях
(`route.path`), а сайт живе на іншому домені, беріть `urlTemplate`: підставлені значення
кодуються, крім `/`.
Пагінація: `none`, `page`, `offset`, `cursor` (значення або повний URL з тіла відповіді),
`link-header` (`rel="next"`). `env:NAME` у заголовках читається з оточення; якщо змінної немає,
джерело не читається й позначається неповним. Ліміти: `maxPages` (50), `maxItems` (5000),
`maxResponseMb` (10), `timeoutMs`, `delayMs`.

Повнота: колекція вважається прочитаною, лише коли сервер віддав порожню сторінку, вичерпано
`x-wp-totalpages` або курсор чи `next` скінчились. Коротка сторінка кінцем не вважається (CMS
може урізати розмір сторінки), повтор курсора чи посилання зупиняє читання як неповне. Неповне
джерело не дає повній перебудові видалити його документи.

Обмеження:
- адресу CMS перевіряють на приватні мережі, як і всі зовнішні запити. Локальний Strapi на
  `localhost:1337` потребує в джерелі явного `"allowPrivateNetworks": true` (див. `docs/SECURITY.md`,
  розділ «Вихідні запити»). Не давайте редагувати `knowledge.config.json` тим, кому не довіряєте
  доступ до внутрішньої мережі сервера;
- `textFormat: "markdown"` поки обробляється як звичайний текст;
- майстер `/setup` створює лише crawler-джерело; `json-api` вписують у `knowledge.config.json`
  вручну;
- оновлення за webhook-ом — див. нижче.

### Оновлення індексу за webhook-ом CMS

`POST /api/webhooks/reindex` ставить у чергу те саме інкрементне оновлення, що й
`npm run knowledge:update`: усі джерела читаються заново, вбудовуються лише змінені документи,
видалення — лише коли всі джерела прочитано повністю. Серія викликів (кожне збереження запису)
зливається в один запуск: оновлення стартує через `WEBHOOK_DEBOUNCE_MS` (30 с) після останнього
виклику; виклик під час запуску дає ще рівно один запуск після нього. `GET` на той самий шлях
показує стан і підсумок останнього запуску.

Увімкнення: `WEBHOOK_SECRET` у `.env`, щонайменше 32 випадкові символи. Без нього маршруту
немає (404). CMS надсилає секрет у заголовку `x-webhook-secret` або `Authorization: Bearer …`:

- **Contentful**: Settings → Webhooks, URL `https://<асистент>/api/webhooks/reindex`, події
  Entry publish/unpublish, Headers → `x-webhook-secret`;
- **Umbraco 13+**: Settings → Webhooks, події Content Published/Unpublished, Headers →
  `x-webhook-secret`;
- **Strapi / Directus**: Settings → Webhooks, заголовок `x-webhook-secret`;
- **WordPress**: плагін webhooks (наприклад WP Webhooks) на `save_post` із тим самим заголовком.

Тіло запиту не читається: який саме запис змінився, оновлення визначає за хешем документів.

## 5. Кілька піддоменів як одна база знань

`site.com`, `blog.site.com`, `docs.site.com` в одному індексі. Два способи, їх можна поєднувати:

- кожен хост — окремий старт: `"startUrls": ["https://site.com/", "https://blog.site.com/",
  "https://docs.site.com/"]`, `"absoluteUrls": true`. Кожен старт читає свою `sitemap.xml`;
- один старт і `"allowedHosts": ["*.site.com"]` (або точні хости): crawler іде за посиланнями на
  ці хости. Сторінки чужого хоста отримують хост в `document_id` і абсолютний URL, тож
  `blog.site.com/about/` і `site.com/about/` — два різні документи. `sitemap.xml` читається
  лише зі стартового хоста.

Шаблон `*.site.com` в `allowedHosts` включає й сам `site.com` (як `documents.allowedHosts`
для PDF), на відміну від CORS-шаблону. Регістр не важить.

Обмеження: якщо стартова адреса редиректить на інший хост (`site.com` → `www.site.com`),
відносні посилання зі сторінки опиняються на «чужому» origin і без `allowedHosts` не
обходяться. Вказуйте стартову адресу без редиректу або додайте хост в `allowedHosts`.
`exclude` і `sourceTypes` зіставляються зі шляхом без хоста, тобто діють на всі хости однаково.

## 6. Кілька сайтів або екземплярів на одному хості / одному Qdrant

Кожен сайт — окремий процес зі своїм `.env`, `site.config.json`, `knowledge.config.json` і
каталогами даних:

```dotenv
# сайт A                              # сайт B
PORT=8787                             PORT=8788
SITE_CONFIG=./sites/a/site.json       SITE_CONFIG=./sites/b/site.json
KNOWLEDGE_CONFIG=./sites/a/kn.json    KNOWLEDGE_CONFIG=./sites/b/kn.json
AUTH_DIR=./data/a/auth                AUTH_DIR=./data/b/auth
MANUAL_DIR=./data/a/manual            MANUAL_DIR=./data/b/manual
QUARANTINE_DIR=./data/a/quarantine    QUARANTINE_DIR=./data/b/quarantine
```

Колекція (`<site id>_knowledge`) і cookie (`assistant_session_<site id>`) розходяться самі, якщо в
сайтів різні `id`. Два екземпляри одного сайту (staging і prod на одному Qdrant) розводять
через `INSTANCE_ID=chnu-staging`. Якщо `QDRANT_COLLECTION` задано явно, воно перемагає — тоді
стежте, щоб у двох `.env` воно не збігалося: повна перебудова одного (`promoteCollection`)
видаляє попередню ціль аліасу і знищила б індекс іншого.

Обмеження: модель Ollama і GPU спільні, черга `LLM_MAX_CONCURRENT` — на процес, а не на хост,
тож два сайти разом дають удвічі більше паралельних генерацій. Кеш моделей (`MODELS_CACHE_DIR`)
можна спільний.

## Міграція чинного екземпляра

- Якщо в `.env` явно задано `QDRANT_COLLECTION=minoru_knowledge` (так у чинному екземплярі й у
  старому `.env.example`), нічого не змінюється.
- Якщо ключа немає, а є `site.config.json`, колекція стає `<site id>_knowledge`, наприклад
  `institute-chnu_knowledge`. Сервер тоді не стартує з підказкою. Варіанти: дописати
  `QDRANT_COLLECTION=minoru_knowledge` або перебудувати індекс (`npm run knowledge:index`).
- Без `site.config.json` лишається `minoru_knowledge`.
- Cookie адмінки перейменовується на `assistant_session_<id>`: після оновлення всі один раз
  входять знову (сесії й так живуть лише в пам'яті до перезапуску).
- `tests/eval/run.ts` досі бере `env.QDRANT_COLLECTION` напряму, тобто legacy-ім'я; для eval
  проти нової колекції задайте її явно.

## Наступні кроки (не зроблено)

- Webhook оновлює всі джерела, а не одне: для великого сайту варто вибіркове оновлення за
  джерелом, що змінилося. Підпис тіла (HMAC) замість спільного секрету — для CMS, що його вміють.
- Contentful `includes` (зв'язані записи) і Strapi blocks у текст.
- Перевірка wildcard-ів на публічні суфікси (Public Suffix List).
- Поле `allowedOrigins` і вибір типу джерела в UI майстра.
- Перезапуск сервера після `apply` у майстрі досі ручний.
