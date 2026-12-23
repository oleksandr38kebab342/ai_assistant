# Ефективний конфіг

Документ-істина про те, яке значення перемагає, коли один і той самий параметр заданий у кількох
місцях. Описує стан коду на коміті `5ec772b` (гілка `refactor/untangle`, після кроків 2.0–2.6 хвилі F2).
Кожен рядок перевірено по коду. Посилання `файл:рядок` вказують на місце, де значення читається або
вирішується. Після кожної зміни правила оновлюйте таблиці в розділах 2 і 4.

Скорочення: **site** — `site.config.json` (`src/site/config.ts`), **knowledge** — `knowledge.config.json`
(`src/config/knowledge.ts`), **env** — `.env` або процесне оточення (`src/config/env.ts`).

# 1. Правило

Розв'язання виконує одна функція: `resolveConfig` (`src/config/resolve.ts:184`). Вона отримує
`env`, `site`, `knowledge` і множину `explicit` (ключі, які присутні в середовищі).

Ключ **присутній** = заданий і не порожній. Порожнє значення (`KEY=`) означає «не задано»
(`src/config/env.ts:173-177`). Присутні ключі збирає `presentEnvKeys` (`env.ts:193`), а процесні
значення використовує `explicitEnvKeys` (`env.ts:199`), тобто і `.env`, і змінні оточення процесу.

Правило для кожного параметра, який можна задати і в env, і в site pack (`pick`, `resolve.ts:16`):

- ключ присутній → перемагає env, **навіть якщо значення дорівнює дефолту**;
- ключ відсутній → перемагає site pack.

Knowledge config діє так:

- сервер бере з нього `sectionTypes`, `html`, `pdfMaxPages` і `ocr` для живої індексації адмінки
  (`src/server.ts:91-104`);
- як запасне значення для `manualDir` і `quarantineDir` (`resolve.ts:165`, `:169`);
- джерела, `defaultLanguage` і решта полів використовує тільки повна індексація. Повна індексація
  отримує конфіг через `indexingConfig` (`resolve.ts:180`), де `manualDir` уже розв'язаний.

Шари, які отримують споживачі: `HttpConfig` (`resolve.ts:25`), `AdminConfig` (`resolve.ts:45`),
`StorageConfig` (`resolve.ts:57`) і вкладені `chat` та `retrieval` у `ResolvedConfig` (`resolve.ts:73`).
Окремого `RetrievalConfig` немає (див. розділ 5).

# 2. Таблиці параметрів

## 2.1. Присутній env перемагає, інакше site pack

| Параметр | Env (дефолт) | Site / knowledge | Хто перемагає | Де вирішується |
|---|---|---|---|---|
| Назва для чату | `ASSISTANT_SITE_NAME` (env.ts:76, без дефолту) | `site.name` (site/config.ts:15) | env, якщо присутній; інакше site.name | resolve.ts:121-123, :206; server.ts:56 |
| Назва в `/api/ai/site` (`name`) | те саме | те саме | те саме, що в чаті | app.ts:115 |
| Заголовок віджета | немає | `branding.title` (site/config.ts:24) | `branding.title`, інакше `name` з `/api/ai/site`. Env сюди не впливає | app.ts:120; public/widget.js:145 |
| Тон | `ASSISTANT_TONE` (env.ts:78, без дефолту) | `chat.tone` (site/config.ts:36, polite) | env, якщо присутній; інакше site | resolve.ts:208 |
| Мова сайту (`locale`) | немає env-ключа | `locale` (site/config.ts, uk) | site. Це мова системних текстів за замовчуванням і запасна мова для короткого неоднозначного питання. Відповідь іде мовою питання: будь-яка мова з бандлом `src/locale/*.json` (uk, en, pl, de) і латинські fr, it, es, pt, nl, cs, sk, які впізнає franc; `languages` лише ставить мови вище в порядку при нічиїй. Російською асистент не відповідає ніколи: питання російською отримує відповідь українською, `ru` у `languages` ігнорується, а сайт із `locale: ru` працює з мовою за замовчуванням (uk) | chat/language.ts (`languagePolicy`) |
| Що вважати темою сайту | немає env-ключа | `chat.topicFromData` (site/config.ts, `queue`); `chat.requireTopic` + `chat.topics` (false, []) | `topicFromData` дивиться, чи трапляється в індексі хоч одне слово питання (у формулюванні мовою сайту, разом із попереднім питанням розмови). `queue` (дефолт): модель відповідає все одно, бо питання з помилкою не можна відкидати, але питання без жодного слова в даних не йде в чергу адмінки, навіть якщо відповіді немає. `refuse`: таке питання отримує «у матеріалах сайту про це нічого немає» без моделі. `off`: дані не перевіряються. Питання іншою мовою перевіряється після перекладу (`rewriteQueries`); якщо перекласти не вдалося, вирішує модель. `requireTopic` — ручний список, за замовчуванням вимкнений; слова з `topics` завжди пропускають питання | chat/service.ts (`notInData`); rag/retrieval.ts (`hasLexicalMatch`) |
| Запитів на хвилину | `RATE_LIMIT_PER_MINUTE` (env.ts:79, 20) | `limits.requestsPerMinute` (site/config.ts:63, 20; межі 1–600) | env, якщо присутній; інакше site | resolve.ts:139; app.ts:64, 107, 109 |
| Максимум символів у повідомленні | `MAX_MESSAGE_CHARS` (env.ts:80, 1000) | `limits.maxMessageChars` (site/config.ts:64, 1000; межі 50–10000) | env, якщо присутній; інакше site. `/api/ai/site` віддає ефективне значення | resolve.ts:140; app.ts:65, 122 |
| Origins для CORS | `CORS_ORIGINS` (env.ts:71, localhost:8787,127.0.0.1:8787) | `widget.allowedOrigins` (site/config.ts:58, порожньо) | `CORS_ORIGINS`, якщо присутній, **замінює** список. Інакше `allowedOrigins`, якщо він непорожній. Інакше значення env (локальні origin) | resolve.ts:130-134; app.ts:66, 80-83 |
| Переписування запиту для пошуку | немає env-ключа | `chat.rewriteQueries` (site/config.ts, true) | Модель коротким викликом (temperature 0, до 64 токенів) переписує формулювання мовою сайту: завжди для питання іншою мовою і як друга спроба для питання мовою сайту без збігів у даних (помилка в слові). Переписане йде лише в пошук, разом з оригіналом меншої ваги; відповідь модель дає на слова відвідувача, його мовою. Час — `rewrite_ms` у лозі ходу | chat/rewrite.ts; chat/service.ts (`planSearch`); rag/turn.ts |
| Повні переліки | немає env-ключа | `chat.extractLists` (site/config.ts, true) | Оглядове питання про програми («Які магістерські програми є?», будь-якою мовою) шукається одним канонічним формулюванням для свого рівня. Модель виписує пункти з кожного знайденого фрагмента окремим коротким викликом. Відповідь — повний список, згрупований за сторінками; його збирає сервер, а не модель. Для іншої мови модель лише перекладає рядки, і рядок, у якого змінились коди чи роки, лишається в оригіналі. Заміряно на індексі сайту інституту: 9 з 9 магістерських програм для uk/en/fr/de; одна відповідь моделлю давала 5–6 | chat/list-extract.ts; rag/turn.ts (`overviewQuestion`, `forStudyLevel`) |
| Webhook оновлення індексу | `WEBHOOK_SECRET` (без дефолту, ≥32 символи), `WEBHOOK_DEBOUNCE_MS` (30000) | немає | лише env. Без секрету маршруту `/api/webhooks/reindex` немає | knowledge/webhook.ts; server.ts (`ReindexScheduler`) |
| topK | `TOP_K` (env.ts:123, 5) | `retrieval.topK` (site/config.ts:46, 5; межі 1–20) | env, якщо присутній; інакше site | resolve.ts:221; server.ts:45 → rag/factory.ts:34 |
| Чанків у контексті | `CONTEXT_CHUNKS` (env.ts:130, 3; межі 1–10) | `retrieval.contextChunks` (site/config.ts:47, 3; межі 1–10) | env, якщо присутній; інакше site | resolve.ts:222; server.ts:65 → chat/service.ts:200 → rag/turn.ts:113. Дефолт 3: rag/turn.ts:33 |
| Режим пошуку | `RETRIEVAL_MODE` (env.ts:84, hybrid) | `retrieval.hybrid` (site/config.ts:48, true) | присутній `RETRIEVAL_MODE` перемагає. Інакше `hybrid: true` дає hybrid, `false` дає dense | resolve.ts:223; server.ts:45-46 → rag/factory.ts:36 |
| Каталог записів адмінки (`manualDir`) | `MANUAL_DIR` (env.ts:151, ./data/manual) | `knowledge.manualDir` (knowledge.ts:156, ./data/manual) | `MANUAL_DIR`, якщо присутній; інакше `knowledge.manualDir` | resolve.ts:165. Похідне: `questionsDir` = `manualDir/questions` (resolve.ts:168) |
| Карантин (`quarantineDir`) | `QUARANTINE_DIR` (env.ts:152, ./data/quarantine) | `knowledge.quarantineDir` (knowledge.ts:158, без дефолту) | `QUARANTINE_DIR`, якщо присутній; інакше `knowledge.quarantineDir`; інакше ./data/quarantine | resolve.ts:169 |

## 2.2. Тільки env (site pack цього ключа не має)

| Ключ (дефолт) | Де читається | Примітка |
|---|---|---|
| `SITE_CONFIG` (./site.config.json), `KNOWLEDGE_CONFIG` (./knowledge.config.json) | env.ts:75, :137 → resolve.ts:171-172 | Сервер (server.ts:24-25), майстер, обидві CLI |
| `AUTH_DIR` (./data/auth) | env.ts:145 → resolve.ts:170 | server.ts:106-110: `users.json`, `audit.log`, `initial-password.txt`; scripts/create-admin.ts:13 |
| `ADMIN_EMAIL` (admin@localhost) | env.ts → `emailSchema` (auth/email.ts) → resolve.ts | server.ts, scripts/create-admin.ts. Те саме правило, що й форма входу; хост без домену верхнього рівня (`admin@localhost`) приймається |
| `ADMIN_PASSWORD` (немає) | env.ts → resolve.ts | server.ts, scripts/create-admin.ts. Діє лише коли `users.json` порожній. Від 10 до 400 символів (`PASSWORD_MIN`, auth/store.ts) — те саме правило, що для зміни пароля; коротший пароль зупиняє створення власника з повідомленням |
| `ADMIN_TOKEN` (немає), `ALLOW_ADMIN_TOKEN` (false), `ADMIN_MAX_UPLOAD_MB` (25) | env.ts → resolveAdmin | Доступ вирішує одне правило `authorize` (auth/policy.ts) для адмінки, майстра й `/api/ai/search`: сесія owner/admin (viewer — лише читання адмінки) або токен, і токен лише з `ALLOW_ADMIN_TOKEN=true` |
| `ADMIN_ALLOWED_ORIGINS` (порожньо) | env.ts → resolveAdmin (`parseAllowedOrigins`) | Додаткові точні origin-и для змінюючих запитів адмінки й логіну, якщо проксі переписує `Host`. Власний origin (`Host` з'єднання) дозволений завжди. Невалідний origin зупиняє старт |
| Таблиця лімітів: `RATE_LIMIT_PER_MINUTE` (20), `LOGIN_RATE_LIMIT` (10), `ADMIN_RATE_LIMIT` (30), `SETUP_RATE_LIMIT` (20), `WEBHOOK_RATE_LIMIT` (60) | env.ts → `HttpConfig.rateLimits` (resolve.ts) → app.ts | Запитів на хвилину на адресу клієнта. Чат і пошук — на маршрут; health і `/api/ai/site` — `max(60, чат)` на маршрут; логін + зміна пароля — один спільний кошик; уся адмінка — один кошик; scan/pack/apply майстра — один кошик; опитування задачі майстра — окремо 60 на маршрут; вебхук — на маршрут. Ліміт перевіряється до авторизації |
| `SESSION_TTL_HOURS` (12) | env.ts → resolve.ts → server.ts | Дубль дефолта: auth/session.ts (`SessionStore`). Max-Age cookie: auth/session.ts (`sessionCookie`, `startSession`) |
| `CONVERSATION_TTL_MINUTES` (60), `MAX_HISTORY_MESSAGES` (10) | env.ts:81, :134 → resolve.ts:228-231 → server.ts:49 | |
| `MAX_CONTEXT_TOKENS` (5000) і `LLM_NUM_CTX` (8192) | env.ts:135, :29 → resolve.ts:213-214 → server.ts:62-63 → chat/service.ts:174-176 | Бюджет контексту ChatService рахується від `LLM_NUM_CTX` для **обох** провайдерів |
| `CLIENT_MAX_INFLIGHT` (1, межі 1–10) | env.ts:57 → resolve.ts:142 → app.ts:130 → chat/controller.ts:53 | Для обох провайдерів: одна генерація на адресу клієнта |
| Черга LLM: `LLM_MAX_CONCURRENT` (1), `LLM_MAX_QUEUED` (20), `LLM_QUEUE_TIMEOUT_MS` (45000) | env.ts:49, :50, :55 → resolve.ts:202-204 → server.ts:48 → ollama/client.ts:91-94 | **Тільки ollama**. Для openai не діють, див. розділ 5 |
| Ollama-специфічні: `LLM_NUM_GPU`, `LLM_THINK` (немає), `LLM_KEEP_ALIVE` (30m) | env.ts:35, :39-42, :43 → resolve.ts:196-201 | Для openai не використовуються (openai.ts:120-131) |
| Спільні LLM: `LLM_TIMEOUT_MS` (120000), `LLM_MAX_TOKENS` (700), `LLM_TEMPERATURE` (0.2) | env.ts:27, :36, :37 | ollama: resolve.ts:195, :198, :199. openai: select.ts:57-59 (`max_tokens`, `temperature`, timeout) |
| `LLM_PROVIDER` (ollama) | env.ts:24 → server.ts:48 | `openai` → `selectLlm`; `ollama` → `new OllamaClient(config.ollama)` |
| `LLM_BASE_URL` (немає), `LLM_API_KEY` (немає) | env.ts:25-26 → select.ts:46-55 | Тільки openai. Без `LLM_BASE_URL` старт падає (select.ts:47-52) |
| `TRUST_PROXY` (немає) | env.ts → app.ts → `parseTrustProxy` | За reverse proxy без нього всі клієнти мають адресу проксі, і ліміт стає спільним. `true` = лише найближчий проксі (раніше Fastify довіряв усім переходам і брав крайню ліву адресу `X-Forwarded-For`, яку пише клієнт) |
| `CHUNK_SIZE` (450), `CHUNK_OVERLAP` (80) | env.ts:131-132, перевірка env.ts:158 → resolve.ts:239-240 → server.ts:91-92; knowledge/cli.ts:34 | Ефективний розмір (indexer.ts:83-84): `min(CHUNK_SIZE, ліміт моделі − заголовок − службові токени)`, але не менше `CHUNK_OVERLAP + 32`. Overlap ≤ budget/3 (indexer.ts:92) |
| `QDRANT_URL`, `QDRANT_API_KEY`, `QDRANT_TIMEOUT_MS` | env.ts → server.ts; knowledge/deps.ts | |
| `QDRANT_COLLECTION` (`<instance id>_knowledge`) | env.ts → `resolveCollectionName` (resolve.ts) → server.ts, knowledge/deps.ts | Явне значення в env перемагає, навіть якщо дорівнює `minoru_knowledge`. Без нього — `<INSTANCE_ID або site.id>_knowledge`; без site pack — `site_knowledge` (наявний `minoru_knowledge` теж знаходиться). Див. ARCHITECTURE-DEPLOYMENTS.md |
| `INSTANCE_ID` (немає → `site.id`) | env.ts → `resolveInstanceId` (resolve.ts) | Ім'я колекції за замовчуванням і cookie сесії `assistant_session_<id>` |
| `BASE_PATH` (немає = корінь) | env.ts → `resolveBasePath` (resolve.ts) → app.ts `rewriteUrl`; Path cookie сесії | Префікс за reverse proxy (`/assistant`). Запити з префіксом і без нього обробляються однаково |
| `EMBEDDING_*`, `RERANK_*`, `MODELS_CACHE_DIR`, `LLM_TOKENIZER` | env напряму: server.ts:36-52, knowledge/cli.ts:35 | Site pack їх не має. Не проходять через ResolvedConfig |
| `HYBRID_SPARSE_WEIGHT`, `RRF_*`, `RECENCY_*`, `LONG_DOCUMENT_PENALTY`, `MAX_CHUNKS_PER_DOCUMENT` | читає rag/factory.ts:35-44 з `Env` | Site pack їх не має |
| `LOG_QUERIES` (true), `NAME_GUARD` (warn), `INJECTION_GUARD` (true) | env.ts:100, :105, :110 → resolve.ts:216-218 | |
| `SERVE_SITE_DIR` (немає) | env.ts:73 → resolve.ts:146 → app.ts:180 | Лише для розробки |

## 2.3. Дубльовані дефолти, хардкод і розбіжності

| Що | Де | Стан |
|---|---|---|
| Enum тону `sharp\|polite` | env.ts:78, site/config.ts:36 | Два місця |
| Мова `'uk'` | site/config.ts:20, site/pack.ts:18, chat/service.ts:169, :195, :216, :355, :374, chat/prompt.ts:26, :78, :119, :123, :152 | Дефолт повторено. Сервер завжди передає `locale`, тож fallback мертвий, але лишається |
| Мова індексації (`knowledge.defaultLanguage`) | knowledge.ts:129; pack.ts:69 (виводить з `site.locale` при створенні); loaders common.ts:61, files.ts:105, linked-documents.ts:177, loaders/manual.ts:27, loaders/sql.ts:115, 136 | Окремий параметр від мови відповіді. Зміна `site.locale` не змінює індексацію |
| Мова ручних записів адмінки | admin/controller.ts:232, :303, :403, :478 (`'uk'` хардкод); knowledge/manual.ts:46, :87, :155 | Мова не береться з конфігу |
| Дефолти LLM | select.ts:20-24 (8192, 700, 0.2, 30m, 120000); openai.ts:78 (120000); ollama/client.ts:91-94 (1 / 2 / 0) | Сервер передає значення env, тож дефолти не використовуються. Але ollama/client.ts без аргументів дає 2 у черзі й 0 мс очікування, env дає 20 і 45000 |
| Сесія TTL (12) | env.ts:146; auth/session.ts:14 | Дубль |
| `maxPages` | knowledge.ts:33 (crawler 500), :107 (PDF 150), :96 (OCR 20); site/pack.ts:19 (500, потрапляє в knowledge.config.json через pack.ts:76); site/scan.ts:39 (200); site/commands.ts:45 (scan 200), :60 (init 500 з PACK_DEFAULTS); setup/routes.ts:24-25 (межі запиту 1000 і 5000) | Різні споживачі, різні дефолти. Поля `maxPages` у site.config.json немає |
| User-Agent (виправлено 02.12.2026: один рядок `DEFAULT_USER_AGENT` у http/outbound.ts, `SiteAssistantBot/1.0`; нижче — історичний стан) | knowledge.ts:36, :118: `Mozilla/5.0 (compatible; MinoruKnowledgeBot/1.0)`; admin/controller.ts:363: `MinoruKnowledgeBot/1.0`; site/scan.ts:46, :60: `Mozilla/5.0 (compatible; SiteAssistant/1.0)` | Краулер бере `source.userAgent` (crawler.ts:62), PDF бере `documents.userAgent` (linked-documents.ts:215). Адмінка і scan — хардкод. Scan не отримує конфіг, `options.userAgent` ніхто не передає |
| Назва віджета і чату | app.ts:115, :120; pack.ts:65 | Pack записує `branding.title = name`. Тому `ASSISTANT_SITE_NAME` змінює чат і `/api/ai/site.name`, але заголовок віджета лишається старим, доки `branding.title` не змінено вручну |

# 3. Як задати налаштування й не здивуватись (оператор)

**Головне правило.** Розкоментований ключ зі значенням у `.env` (або змінна оточення процесу) перемагає
`site.config.json`, навіть якщо значення дорівнює дефолту. Перевірено: `TOP_K=5` при `retrieval.topK: 8`
дає 5. Жодного попередження при старті немає.

**Ключі, які перекривають site pack.** Ці десять ключів мають аналог у site або knowledge config:

| Ключ | Що перекриває | Значення в `.env.example` |
|---|---|---|
| `ASSISTANT_SITE_NAME` | назва в чаті і `/api/ai/site.name` | порожній (рядок 124) |
| `ASSISTANT_TONE` | тон | порожній (рядок 126) |
| `RATE_LIMIT_PER_MINUTE` | `limits.requestsPerMinute` | закоментований (рядок 145) |
| `MAX_MESSAGE_CHARS` | `limits.maxMessageChars` | закоментований (рядок 146) |
| `CORS_ORIGINS` | `widget.allowedOrigins` | закоментований (рядок 138) |
| `TOP_K` | `retrieval.topK` | закоментований (рядок 76) |
| `CONTEXT_CHUNKS` | `retrieval.contextChunks` | закоментований (рядок 80) |
| `RETRIEVAL_MODE` | `retrieval.hybrid` | закоментований (рядок 84) |
| `MANUAL_DIR` | `knowledge.manualDir` | немає в `.env.example` |
| `QUARANTINE_DIR` | `knowledge.quarantineDir` | немає в `.env.example` |

**Пастка.** Копіювання `.env.example` з розкоментованими `TOP_K`, `RETRIEVAL_MODE`, `CORS_ORIGINS`,
`RATE_LIMIT_PER_MINUTE`, `MAX_MESSAGE_CHARS` або `CONTEXT_CHUNKS` тихо вимикає відповідні значення
з `site.config.json`. Порожній `KEY=` безпечний: він означає «не задано».

**Перевірка на своїй інсталяції.**

Які з перекривальних ключів задані (Git Bash):

```bash
grep -E '^(ASSISTANT_SITE_NAME|ASSISTANT_TONE|RATE_LIMIT_PER_MINUTE|MAX_MESSAGE_CHARS|CORS_ORIGINS|TOP_K|CONTEXT_CHUNKS|RETRIEVAL_MODE|MANUAL_DIR|QUARANTINE_DIR)=.+' .env
```

Те саме в PowerShell:

```powershell
Select-String -Path .env -Pattern '^(ASSISTANT_SITE_NAME|ASSISTANT_TONE|RATE_LIMIT_PER_MINUTE|MAX_MESSAGE_CHARS|CORS_ORIGINS|TOP_K|CONTEXT_CHUNKS|RETRIEVAL_MODE|MANUAL_DIR|QUARANTINE_DIR)=.+'
```

Що сервер віддає зараз (назва і ліміт повідомлення; сервер має бути запущений):

```bash
curl -s http://127.0.0.1:8787/api/ai/site
```

У відповіді поля `name` і `limits.maxMessageChars` показують ефективні значення.

**Коли зміна діє.**

- Сервер читає `.env`, `site.config.json` і `knowledge.config.json` один раз при старті (`src/server.ts:24-26`).
  Після змін перезапустіть його.
- `.env` шукається в поточному каталозі процесу (`src/config/env.ts:4`). Запускайте сервер з кореня проєкту.
- Сервер не стартує, якщо немає одного з двох конфігів (`src/server.ts:24-25`) або якщо значення env не проходить
  схему. Тоді виводиться `Invalid environment configuration` з переліком ключів (`env.ts:181-185`).
- Майстер після застосування повертає `restartRequired: true` (`src/setup/routes.ts:336`). Без перезапуску нові конфіги не діють.
- Зміна джерел індексації потребує `npm run knowledge:index -- --force` (або `knowledge:update`).

**Чи відкрито майстер.** На першому запуску майстер відкритий для власника: увійдіть в `/admin` (пароль —
`ADMIN_PASSWORD` або `AUTH_DIR/initial-password.txt`) і відкрийте `/setup` у тому ж браузері. Без входу — токен:
`ALLOW_ADMIN_TOKEN=true` і `ADMIN_TOKEN=<щонайменше 32 випадкові символи>`. Після першого **успішного**
застосування (індексацію завершено) сервер пише `AUTH_DIR/setup-closed.json`, і scan/pack/apply відповідають
`410 setup_closed` будь-кому, навіть із правильним токеном. Щоб відкрити знову, власник видаляє цей файл на сервері
(перезапуск не потрібен). Невдала індексація майстер не закриває. На встановленні, налаштованому до цієї зміни,
файлу немає: там діє колишнє `409 already_configured` + підтвердження `force`; щоб закрити майстер вручну, створіть
`setup-closed.json` (будь-який вміст) або тримайте `ALLOW_ADMIN_TOKEN=false`.

**LLM.** Для `LLM_PROVIDER=openai` ліміти черги `LLM_MAX_CONCURRENT`, `LLM_MAX_QUEUED`, `LLM_QUEUE_TIMEOUT_MS`
не діють. Одночасність обмежує тільки `CLIENT_MAX_INFLIGHT` (одна генерація на адресу). Детально в розділі 5.

**Reverse proxy.** Задайте `TRUST_PROXY` (`true` або `1` — найближчий проксі, більше число — стільки переходів,
або список адрес). Без нього всі ліміти рахують усіх відвідувачів разом. Перевірка Origin адмінки порівнює з
`Host`, з яким прийшло з'єднання (не з `X-Forwarded-Host`): якщо проксі переписує `Host`, задайте
`ADMIN_ALLOWED_ORIGINS=https://<публічний хост>`, інакше логін і зміни в адмінці отримають `403 bad_origin`.

# 4. Поведінкові зміни для вже розгорнутих систем

Кожен пункт звірено з попереднім станом коду (`git show 568a553:<файл>`) і з поточним.

| # | Що змінилось | Було | Стало | Дія оператора |
|---|---|---|---|---|
| 1 | Ключі з `.env` тепер діють на сервері | `RATE_LIMIT_PER_MINUTE`, `MAX_MESSAGE_CHARS`, `TOP_K`, `CONTEXT_CHUNKS` завжди брались із site (`src/app.ts`, `src/server.ts:53` у 568a553); `CONTEXT_CHUNKS` не читався ніде | Присутній env перемагає site | Перевірте `.env` на ці ключі. Якщо значення відрізняються від site pack, поведінка зміниться |
| 2 | Режим пошуку | `site.retrieval.hybrid: false` давав dense завжди (`src/rag/factory.ts:36` у 568a553) | Присутній `RETRIEVAL_MODE=hybrid` перемагає, і режим стає hybrid | Якщо в `.env` є `RETRIEVAL_MODE=hybrid`, а в site `hybrid: false`, сервер тепер працює hybrid |
| 3 | CORS | Об'єднання site і env, `localhost` завжди (`src/app.ts:61-64` у 568a553) | `CORS_ORIGINS`, якщо присутній, замінює список. Інакше `allowedOrigins`, якщо непорожній. Інакше локальні origin | Якщо `widget.allowedOrigins` непорожній і `CORS_ORIGINS` не задано, `localhost` перестає дозволятись. Крос-доменна розробка з localhost вимагає явного `CORS_ORIGINS` з потрібними origin |
| 4 | Назва в `/api/ai/site` | `site.name` | `ASSISTANT_SITE_NAME`, якщо присутній. `limits.maxMessageChars` віддає ефективне значення | Заголовок віджета не змінюється, якщо `branding.title` задано (app.ts:120) |
| 5 | Каталог записів адмінки, питань і посилань (`manualDir`) | Сервер і адмінка брали `MANUAL_DIR` з env (`src/server.ts:73` у 568a553). Повна індексація брала `knowledge.manualDir` | Один шлях: `MANUAL_DIR`, якщо присутній, інакше `knowledge.manualDir` | Якщо `MANUAL_DIR` не задано, а `knowledge.config.json` вказує інший `manualDir`, сервер і адмінка тепер читають каталог із knowledge config. Записи старого каталогу адмінка не покаже. Перенесіть `records/`, `uploads/`, `links/`, `questions/` або задайте `MANUAL_DIR` явно |
| 6 | `knowledge:index`, `knowledge:update`, `knowledge:preview` і `manualDir` | Завжди `knowledge.manualDir` | `MANUAL_DIR`, якщо присутній, інакше `knowledge.manualDir` (knowledge/commands.ts:103-108) | Перевірте, що індексація читає той самий каталог, що й адмінка |
| 7 | Карантин у CLI | `knowledge:index` і `preview` брали `QUARANTINE_DIR` з env. `knowledge.quarantineDir` не читався | `QUARANTINE_DIR`, якщо присутній; інакше `knowledge.quarantineDir`; інакше `./data/quarantine` (resolve.ts:169) | Якщо `knowledge.quarantineDir` задано в конфігу, а `QUARANTINE_DIR` ні, карантин тепер у каталозі з конфігу |
| 8 | `site:init` | Писав `site.config.json` і `knowledge.config.json` у поточний каталог (`src/site/cli.ts:88-89` у 568a553) | Пише в `SITE_CONFIG` і `KNOWLEDGE_CONFIG` (site/commands.ts:71-72) | Якщо ці ключі вказують на інші шляхи, файли тепер там |
| 9 | `site:export` | За замовчуванням читав `site.config.json` і `knowledge.config.json` з CWD | Читає шляхи з `SITE_CONFIG` і `KNOWLEDGE_CONFIG` (commands.ts:81) | |
| 10 | `site:import` | Не змінився: пише `site.config.json` і `knowledge.config.json` у `--out` (за замовчуванням `.`) | Не читає `SITE_CONFIG`/`KNOWLEDGE_CONFIG` (commands.ts:90-94) | Для потрібного розташування задавайте `--out` |

# 5. Що залишилось відкритим

## 5.1. Закрито (перевірено по коду)

- **CLI знань і CLI сайту не читають власні шляхи.** Обидва беруть `StorageConfig` через `resolveStorage`
  (`src/knowledge/cli.ts:30`, `src/site/cli.ts:11`). `site:init` і `site:export` пишуть і читають шляхи з env.
- **SQL-лоадер не читає `process.env`.** Єдине читання в `src` — `envSecret` (`src/config/secrets.ts:8`).
  Лоадер отримує `SecretReader` (`src/knowledge/loaders/sql.ts:26-32`).
- **Один створювач site pack.** `buildSitePack` (`src/site/pack.ts:55`) викликають майстер
  (`src/setup/routes.ts:142`) і `site:init` (`src/site/commands.ts:62`).

## 5.2. Відкрито

1. **`RetrievalConfig` не створено.** `createRetriever` приймає весь `Env` (`src/rag/factory.ts:26-27`), а
   `KnowledgeCommandDeps.retrieval` теж `Env` (`src/knowledge/commands.ts:62`). Сервер передає лише `topK` і `mode`
   (`src/server.ts:44-47`). `maxPerDocument`, ваги, `rrfK`, reranker беруться з env напряму (`factory.ts:35-44`).
   Заплановано в кроці 2.3.
2. **`knowledge:search` бере `TOP_K` і `RETRIEVAL_MODE` з env, а не з розв'язаного конфігу.**
   `src/knowledge/commands.ts:219` і `src/knowledge/cli.ts:36`. Якщо `retrieval.topK` або `hybrid` у site pack
   відрізняються від env-дефолтів (5 і hybrid), `search` покаже інше, ніж сервер. Те саме в `tests/eval/run.ts:64, :72`.
3. **Черга LLM діє лише для ollama.** Для openai немає черги: `load` повертає `waiting: 0`
   (`src/llm/openai.ts:95-96`), а `select.ts:45-61` не передає лімітів. Заплановано у хвилі 3.
4. **Три різні User-Agent.** Див. таблицю 2.3.
5. ~~**Дефолт `ADMIN_EMAIL=admin@localhost` не проходить власну схему.**~~ Виправлено у хвилі 8 (F6): env і форма
   входу перевіряють одним `emailSchema` (`src/auth/email.ts`), який приймає `admin@localhost`.
6. **Два джерела мови.** `site.locale` (мова відповіді) і `knowledge.defaultLanguage` (мова індексації).
   `pack.ts:69` виводить друге з першого лише при створенні пакета.
7. **`branding.title` перекриває назву віджета.** Див. таблицю 2.3.
8. **Env-значення обходять межі site-схеми.** `TOP_K` (env.ts:123), `RATE_LIMIT_PER_MINUTE` (env.ts:79) і
   `MAX_MESSAGE_CHARS` (env.ts:80) перевіряються лише на `positive()`. Site-схема обмежує: topK 1–20
   (site/config.ts:46), rate 1–600 (:63), maxMessageChars 50–10000 (:64). Значення поза межами з `.env` приймаються.
9. **Хардкод `'uk'` для ручних записів адмінки.** `src/admin/controller.ts:232, :303, :403, :478`.
10. **Дефолти черги ollama розходяться з env.** `src/ollama/client.ts:91-94` (2 і 0) проти env (20 і 45000).
    Сервер їх перекриває, але прямий виклик `new OllamaClient({...})` без аргументів дає інші значення.
11. **Майстер не передає `secrets` до `loadDocuments`.** `src/setup/routes.ts:311-313`. Сьогодні це не
    спрацьовує: `packFor` створює лише джерела `crawler` (`src/site/pack.ts:70-80`). Але якщо з'явиться SQL-джерело
    з `env:`-рядком підключення, майстер його не прочитає.

# 6. Перевірка

- Модульні тести правил: `npx vitest run tests/unit/config-resolve.test.ts tests/unit/site-config.test.ts`
  (на `5ec772b`: 57 з 57 пройдено).
- Читання процесного оточення: `grep -rn "process\.env" src` дає код лише в `src/config/env.ts:197` і `:199`
  та в `src/config/secrets.ts:8`. Решта збігів (`env.ts:179`, `secrets.ts:3`, `knowledge/loaders/index.ts:55`) — коментарі.
- Читання `CONTEXT_CHUNKS`: `grep -rn "CONTEXT_CHUNKS" src` дає `env.ts:130`, `resolve.ts:222`,
  `rag/turn.ts:33` і `rag/turn.ts:113` (дефолт і його використання). Жодного іншого читання немає.

# 7. Резервні моделі й сповіщення в Telegram

## 7.1. Резервні моделі (LLM fallback)

Коли локальна модель (Ollama або `LLM_PROVIDER=openai`) не відповіла до першого тексту відповіді, відповідь
бере Gemini, а якщо й він не відповів, то DeepSeek. Резервна модель працює лише тоді, коли задано її ключ.
Без жодного ключа система працює як раніше: локальна модель і більше нічого.

| Ключ | Дефолт | Що робить |
|---|---|---|
| `GEMINI_API_KEY` | немає | Вмикає Gemini. Без ключа Gemini не викликається |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Модель Gemini |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI-сумісна адреса Gemini (версія API вже в адресі) |
| `DEEPSEEK_API_KEY` | немає | Вмикає DeepSeek |
| `DEEPSEEK_MODEL` | `deepseek-flash` | Модель DeepSeek |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | Адреса DeepSeek |
| `LLM_FALLBACK_TIMEOUT_MS` | 60000 | Таймаут однієї резервної відповіді |
| `LLM_FALLBACK_MAX_CONCURRENT` | 4 | Скільки резервних запитів ідуть одночасно (решта чекає в черзі) |
| `LLM_PRIMARY_RETRY_MS` | 60000 | Скільки локальна модель пропускається після збою, перш ніж її знову спробують |

Правила ланцюжка (`src/llm/fallback.ts`):

- Збій (`unavailable`, `timeout`) локальної моделі переводить її в стан «недоступна» на `LLM_PRIMARY_RETRY_MS`.
  Зайнятість черги (`busy`) не є збоєм: запит іде далі, але локальна модель не позначається недоступною.
- Відповідь ніколи не змішує дві моделі: якщо текст уже пішов, помилка не переводить на інший провайдер.
- Перерване відвідувачем (`aborted`) запит не переводиться далі.
- Стан ланцюжка видно в `GET /api/admin/overview` (поле `llm_chain`) і на картці «Моделі» адмін-панелі.

**Увага, приватність.** Коли задано ключ резервної моделі і локальна модель не відповідає, питання відвідувача
і фрагменти сайту, які знайшов пошук, надсилаються до Google (Gemini) або DeepSeek. Вони виходять за межі сервера.
Безкоштовний тариф Gemini може використовувати ці дані для покращення продуктів Google. Для сайтів з
персональними даними лишайте ключі порожніми. Деталі: `docs/SECURITY.md`.

## 7.2. Сповіщення в Telegram

Адміністратор налаштовує адресатів у розділі «Сповіщення» адмін-панелі. Кожен адресат — це назва, токен бота
(від @BotFather), ID чату, увімкнено чи ні, і список типів подій. Налаштування зберігаються у файлі
`AUTH_DIR/alerts.json` (права 0600 на POSIX). Адресатів не більше 10.

Типи подій (`src/alerts/types.ts`):

| Тип | Коли |
|---|---|
| `llm_primary_failed` | Локальна модель не відповіла, працює резервна |
| `llm_primary_recovered` | Локальна модель знову відповідає |
| `llm_fallback_failed` | Резервна модель не відповіла |
| `llm_all_failed` | Жодна модель не відповіла (відвідувач отримав помилку) |
| `question_new` | Нове питання без відповіді потрапило в чергу адміністратора (повтори не сповіщають) |

Обмеження частоти: для `llm_*` не більше одного повідомлення на 10 хвилин для однієї пари «адресат + тип +
модель»; для `question_new` не більше 30 на годину для адресата. Сповіщення надсилаються у фоні й не затримують відповідь у чаті.

Як знайти ID чату: напишіть боту з потрібного акаунта або додайте його в групу, потім відкрийте
`https://api.telegram.org/bot<токен>/getUpdates` і візьміть `chat.id`. Для групи ID від’ємний, для каналу — `@назва`.

Адмін-маршрути: `GET /api/admin/alerts`, `POST /api/admin/alerts`, `PUT /api/admin/alerts/:id`,
`DELETE /api/admin/alerts/:id`, `POST /api/admin/alerts/:id/test`. Токен у відповідях завжди замаскований
(`tokenMasked`, наприклад `…xyz9`); порожній `token` при оновленні означає «не змінювати».
