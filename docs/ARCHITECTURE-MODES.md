# Архітектурні режими: моноліт → розділені сервіси → мікросервіси

Одна кодова база має працювати в трьох режимах. Різниця — лише в тому, які процеси винесені
окремо; контракти (HTTP API, Qdrant, OpenAI-сумісний LLM, SQL read-only) не змінюються.

---

## 1. Моноліт (за замовчуванням)

```
[Node: Fastify + Chat + Retriever + Embedder + Indexer CLI]
        ├── Qdrant (локально або Docker)
        └── Ollama (локально) / OpenAI-сумісний API
```

- Один процес, один сайт, один адмін.
- `npm start`, `npm run knowledge:index`.
- Qdrant і Ollama можуть бути на тому ж хості.
- Підходить: малий/середній сайт, один клієнт, до ~100k чанків, одна GPU.

**Плюси:** мінімум рухомих частин, прості backup/restore.
**Мінуси:** індексація конкурує з чатом за CPU/GPU; рестарт зупиняє все.

---

## 2. Розділені сервіси (рекомендовано для продакшену)

```
[Web/API: Fastify, stateless]  →  Qdrant (окремий вузол/контейнер)
        │                      →  Ollama/OpenAI (окремий GPU-вузол)
        │
[Indexer worker: CLI/Job]      →  ті самі Qdrant + embeddings
        │
[Admin/Setup: той самий API або окремий процес]
```

- API не виконує індексацію; `knowledge:index`/`update` запускається окремо (cron, CI, worker).
- Qdrant і LLM задаються через env: `QDRANT_URL`, `OLLAMA_URL`/`LLM_BASE_URL`.
- Можна мати кілька API-інстансів за reverse proxy; стан — Qdrant + `data/manual` на спільному
  томі (або SQL для manual).
- Підходить: кілька сайтів-інстансів, окремий GPU-сервер, більший трафік.

**Плюси:** індексація не блокує чат; можна масштабувати API; GPU окремо.
**Мінуси:** треба керувати кількома сервісами, спільним томом і чергою.

---

## 3. Мікросервіси (для SaaS/агенції)

```
Gateway / Auth (OIDC/session)
   ├── Chat API        ─┐
   ├── Admin API        ├── Qdrant (tenant collections)
   ├── Indexer worker   ─┘   ├── queue (Redis/Postgres)
   ├── Embedding service (optional Python sidecar)
   └── LLM gateway (Ollama/OpenAI-compatible)
```

- Кожен сайт = `tenant_id`; колекція `rag_<tenant>`, свій `data/manual`.
- Indexer — черга задач; API лише читає.
- Embeddings можуть бути окремим сервісом (fastembed/sentence-transformers), якщо локальний
  ONNX на CPU не тягне обсяг.
- Auth — сесії + ролі + аудит; OIDC для B2B.
- Підходить: багато клієнтів, ізоляція, SLA, різні мови/стек.

**Плюси:** ізоляція, масштабування, незалежні релізи.
**Мінуси:** найбільша складність; потрібні тенанти, черга, спостережуваність, міграції.

---

## 4. Матриця конфігурації

| Компонент | Моноліт | Розділені | Мікросервіси |
|---|---|---|---|
| API | той самий процес | 1..N інстансів | gateway + chat/admin |
| Indexer | CLI вручну | окремий worker/cron | черга задач |
| Qdrant | localhost | окремий вузол | cluster, колекція/тенант |
| LLM | локальна Ollama | GPU-сервер | LLM gateway |
| Embeddings | in-process | in-process/API | окремий сервіс |
| Manual Q&A | `data/manual` | спільний том | SQL/object storage |
| Auth | ADMIN_TOKEN | ADMIN_TOKEN | users/sessions/roles/OIDC |
| Мови | per-site locale | per-site | per-tenant |
| Моніторинг | health | health + метрики | tracing/metrics/alerts |

---

## 5. Що вже підтримується кодом

- `QDRANT_URL`, `OLLAMA_URL`, `LLM_PROVIDER=openai`, `LLM_BASE_URL` — зовнішні сервіси.
- `npm run knowledge:index|update` — окремий індексатор.
- `site.config.json` — бренд, мова, топіки, ліміти, retrieval.
- `knowledge.config.json` — crawler/html-dir/files/SQL/manual.
- SQL read-only: SQLite/PostgreSQL/MySQL, whitelist, `LIMIT`.
- Будь-яка мова запиту: мовний детектор + prompt «answer in <language>»; відмови uk/en,
  для інших — англійська/маркер `NO_ANSWER:`.

## 6. Що треба для повного SaaS

1. `users`, `sessions`, `roles`, `audit_log`, `tenant_id`.
2. Колекція й `MANUAL_DIR` на тенанта; ізоляційні тести.
3. Черга індексації (Redis/Postgres) замість in-memory job.
4. OIDC для B2B.
5. Метрики/трейси/алерти, backup/restore, міграції site pack.
6. Playwright для SPA (окремий opt-in worker).

## 7. Правило вибору

- **1 сайт, 1 адмін** → моноліт.
- **1 сайт, багато трафіку або окремий GPU** → розділені сервіси.
- **Багато клієнтів** → мікросервіси + тенанти + auth; без цього не продавати.
