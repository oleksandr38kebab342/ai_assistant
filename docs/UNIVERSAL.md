# Універсальний RAG-асистент: швидкий старт

Одна інсталяція — один сайт. Усе, що специфічне для сайту, живе в двох файлах:

- `site.config.json` — назва, мова, домени, бренд, тон, ліміти (`SITE_CONFIG`);
- `knowledge.config.json` — джерела: краулер, файли, SQL, ручні Q&A.

Код ядра не містить назви чи промптів конкретного сайту.

## 1. Створити site pack для нового сайту

Майстер приймає сесію власника (спершу увійдіть у `/admin` паролем) або, з
`ALLOW_ADMIN_TOKEN=true`, спільний `ADMIN_TOKEN` (32+ випадкових символів). Після першого
успішного застосування він **закривається сам**: сервер пише `AUTH_DIR/setup-closed.json`, і
`/api/setup/*` відповідає `410 setup_closed`. Щоб відкрити його знову, видаліть цей файл
(перезапуск не потрібен). Токен після налаштування краще вимкнути (`ALLOW_ADMIN_TOKEN=false`).

Найпростіше — увійти в `/admin`, відкрити `http://localhost:8787/setup` (або вставити `ADMIN_TOKEN`), вказати адресу сайту,
перевірити назву й натиснути **«Застосувати й проіндексувати»**. Конфіги запишуться, індексація
піде у фоні; після завершення перезапустіть сервер.

Те саме через CLI:

```bash
npm run site:scan -- --url https://example.com
npm run site:init -- --url https://example.com --name "Example" --max-pages 300
```

`site:init` створює `site.config.json` і `knowledge.config.json` з увімкненим краулером.
Далі — індексація:

```bash
npm run knowledge:index -- --force
npm start
```

Віджет: `http://localhost:8787/widget.js`, асистент: `/asystent`, адмінка: `/admin`.

## 1.1 Будь-яка мова

Асистент відповідає тією мовою, якою написане останнє повідомлення. Мову визначає
`src/chat/language.ts` (franc + перевірка письма), а промпт отримує явну вказівку
«Answer in <language>» — навіть якщо контекст сайту іншою мовою.

- `uka`/`ukr` → українська; короткі українські фрази розпізнаються за літерами і/ї/є/ґ.
- Будь-яка інша мова → відповідь нею; якщо мову не визначено, береться `locale` із site pack.
- Детерміновані guards (off-topic, правила) працюють для uk/en; для інших мов відповідальність
  на промпті, щоб не різати нормальні відповіді.
- «Немає відповіді» розпізнається за маркером `NO_ANSWER:` у будь-якій мові + резервні
  regex для uk/en/de/fr/es/pl.
- BM25-стемінг застосовується лише до кирилиці; латинські слова не обрізаються, CJK ділиться
  по символах.

Після зміни токенізації/моделі ембедингів потрібна повна переіндексація.

## 2. Експорт / імпорт site pack

```bash
npm run site:export -- --out example-pack.json
npm run site:import -- --from example-pack.json --out ./new-site
npm run site:export -- --site site.config.json --knowledge knowledge.config.json
```

Пакет містить `site` + `knowledge` + `schemaVersion`; при імпорті обидва конфіги валідуються,
небезпечні джерела не пройдуть. Імпорт не перезаписує файли без `--force`.

## 3. SQL-джерело (дозволені таблиці)

Додайте джерело в `knowledge.config.json`:

```json
{
  "type": "sql",
  "driver": "sqlite",
  "connection": "./data/shop.db",
  "tables": [
    {
      "table": "products",
      "primaryKey": "id",
      "updatedAt": "updated_at",
      "columns": ["name", "description", "price", "currency", "category"],
      "where": "is_published = 1",
      "limit": 1000,
      "template": "Товар: {name}. Категорія: {category}. Ціна: {price} {currency}. {description}",
      "titleColumn": "name",
      "urlTemplate": "/product/{id}",
      "sourceType": "other"
    }
  ]
}
```

Правила:

- `driver` — `sqlite` (вбудований `node:sqlite`), `postgres` (`pg`), `mysql` (`mysql2`) або
  `mssql` (MS SQL Server, пакет `mssql`, див. нижче). Сесія **read-only**.
- `connection` — шлях до файлу або `env:NAME` (значення зі змінної оточення). Для `mssql` це
  рядок підключення, наприклад `Server=host,1433;Database=UmbracoDb;User Id=assistant_reader;Password=...;Encrypt=true`.
- `table`, `columns`, `primaryKey`, `updatedAt`, `titleColumn` — лише прості ідентифікатори.
- `columns` — allowlist: у текст і метадані документа потрапляють тільки ці колонки (плюс
  `primaryKey` і `updatedAt`). `template`, `urlTemplate` і `titleColumn` можуть посилатися лише
  на них; інакше конфіг не проходить перевірку, і помилка називає колонку.
- Колонки, імена яких схожі на персональні дані (`email`, `phone`, `password`, `token`,
  `address`, `card`, `birth` тощо; повний список — `SENSITIVE_COLUMN` у
  `src/config/knowledge.ts`), не проходять перевірку, поки їх не перелічено в
  `allowSensitiveColumns`: `"allowSensitiveColumns": ["contact_email"]`.
- `maskPii` (за замовчуванням `true`): e-mail і телефони в тексті та заголовку замінюються на
  `[email]` і `[phone]`. Вимикайте, лише якщо текст точно без персональних даних.
- `where` — один простий фільтр: порівняння (`= <> != < > <= >=`), `AND OR NOT IS IN LIKE
  BETWEEN`, імена колонок, числа, рядки в одинарних лапках (`''` усередині), дужки. Приклад:
  `is_published = 1 AND status = 'live'`. **Не можна:** підзапити, `SELECT`/`WITH`/`UNION`, виклики
  функцій (`LOWER(x)`), `;`, `--`, `/* */`, `#`, лапки `"`, backtick, backslash, ключові слова
  `ORDER`, `LIMIT`, `GROUP`. Це перевіряє конфіг при запуску, а не лише документація.
- Рядки читаються за `primaryKey` (`ORDER BY`), тож набір при `limit` стабільний. Якщо рядків
  більше за `limit`, індексується перших `limit`, а в звіті з'являється попередження
  `more than N rows, only the first N by id were indexed`. Це не помилка: обрізання задане
  навмисно.
- HTML у значеннях (`<p>`, `<b>`, `&nbsp;`) перетворюється на текст: теги прибираються, блоки
  дають перенос рядка, сутності декодуються.
- `titleColumn` рекомендований. Без нього заголовком стає перший рядок тексту, і в звіті
  з'являється попередження `no titleColumn, titles are taken from the first line of the text`.
- рядок = один документ; `template` — текст, який піде в індекс; `urlTemplate` не має
  містити персональних даних, бо посилання видно відвідувачам.
- БД відкривається **read-only**, `LIMIT` обов'язковий (максимум 10 000).

Перевірити, що саме буде проіндексовано (preview включає і SQL-джерела):

```bash
npm run knowledge:preview
```

### Рекомендований режим: лише VIEW

Найнадійніше — не давати читачу доступу до таблиць. Створіть VIEW з потрібними колонками й
рядками, а читачеві дайте `SELECT` лише на нього. БД обмежує рядки й колонки незалежно від
конфігу, тож навіть помилка в `where` нічого більше не відкриє.

**PostgreSQL:**

```sql
CREATE VIEW v_assistant_pages AS
  SELECT id, title, body, updated_at FROM pages WHERE is_published;
CREATE ROLE assistant_reader LOGIN PASSWORD '<сильний пароль>';
GRANT CONNECT ON DATABASE shop TO assistant_reader;
GRANT USAGE ON SCHEMA public TO assistant_reader;
GRANT SELECT ON v_assistant_pages TO assistant_reader;
```

Не виконуйте `ALTER DEFAULT PRIVILEGES`: він відкриє всі майбутні таблиці. Конфіг:
`"connection": "env:ASSISTANT_DB_URL"`, `"table": "v_assistant_pages"`.

**MySQL:**

```sql
CREATE VIEW shop.v_assistant_pages AS
  SELECT id, title, body, updated_at FROM shop.pages WHERE is_published = 1;
CREATE USER 'assistant_reader'@'<хост сервера>' IDENTIFIED BY '<сильний пароль>';
GRANT SELECT ON shop.v_assistant_pages TO 'assistant_reader'@'<хост сервера>';
```

VIEW з `SQL SECURITY DEFINER` (типовий режим) читає таблиці від імені власника, тож читачеві
права на таблицю не потрібні.

**SQLite:** VIEW тут не ізолює: файл відкривається read-only, але читається увесь. Створіть
окремий файл лише з потрібними даними і вкажіть його в `connection`:

```sql
ATTACH 'shop.db' AS shop;
CREATE TABLE pages AS SELECT id, title, body, updated_at FROM shop.pages WHERE is_published = 1;
DETACH shop;
```

**MS SQL Server** (`"driver": "mssql"`):

- Пакет `mssql` не входить у залежності проєкту. Встановіть його окремо: `npm install mssql`.
  Поки його немає, джерело дає в звіті `sql: cannot connect: MS SQL driver is not installed: run
  "npm install mssql"`; інші джерела індексуються як звичайно.
- Драйвер ще не перевірявся на живому сервері (перевірено лише на мок-клієнті). Перший запуск
  робіть на тестовій базі.
- SQL Server не має read-only сесії, тому кожен запит іде в транзакції, яку завжди відкочують:
  запит не може нічого зберегти. Справжній захист — права логіна: він має мати `SELECT` лише на
  VIEW і `db_denydatawriter`.
- Читання йде через `SELECT TOP (limit+1)`, а не `LIMIT`; `limit`, `where` і попередження про
  обрізання працюють як для інших драйверів.
- Імена таблиць і колонок не беруться в квадратні дужки: колонка з назвою, зарезервованою в
  T-SQL (`order`, `user`), не пройде. Назвіть її інакше в VIEW.

```sql
CREATE VIEW dbo.v_assistant_pages AS
  SELECT id, title, body, updated_at FROM dbo.pages WHERE is_published = 1;

CREATE LOGIN assistant_reader WITH PASSWORD = N'<сильний пароль>', CHECK_POLICY = ON;
USE [UmbracoDb];
CREATE USER assistant_reader FOR LOGIN assistant_reader WITH DEFAULT_SCHEMA = [dbo];
GRANT SELECT ON OBJECT::dbo.v_assistant_pages TO assistant_reader;
ALTER ROLE db_denydatawriter ADD MEMBER assistant_reader;
```

Конфіг: `"connection": "env:ASSISTANT_MSSQL_URL"`, `"table": "v_assistant_pages"`. Значення змінної —
рядок підключення з логіном `assistant_reader`, пароль лише в оточенні, не в конфігу.

Не використовуйте `db_datareader`: він дає читання всіх таблиць, включно з користувачами CMS.
Не робіть `DENY SELECT ON SCHEMA::dbo`: він перекриє `GRANT` на VIEW. VIEW і таблиці мають бути
в одній схемі (`dbo`), інакше ланцюжок власності не працює і читання VIEW відмовить.

## 4. Що вже є і чого ще немає

Є:

- `SiteConfig` + `site.config.json`, публічний `GET /api/ai/site`;
- бренд віджета з site pack (назва, колір, ліміт символів);
- SQL-джерело з whitelist і read-only SQLite/PostgreSQL/MySQL;
- `site:scan`, `site:init`, `site:export`, `site:import`;
- веб-майстер `/setup`: скан, download site pack, apply + фонова індексація;
- OpenAI-сумісний LLM-провайдер (`LLM_PROVIDER=openai`);
- тести на конфіг, SQL, pack, scan, setup, провайдер.

Немає (наступні етапи):

- Playwright для SPA;
- golden-set оцінка якості;
- автоматичний перезапуск сервера після `/setup` (зараз — вручну).
