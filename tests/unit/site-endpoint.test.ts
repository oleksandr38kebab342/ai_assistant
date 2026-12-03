import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { ChatService } from '../../src/chat/service.js';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../src/config/resolve.js';
import type { LlmClient } from '../../src/llm/types.js';
import type { KnowledgeRepository } from '../../src/qdrant/repository.js';
import type { Retriever } from '../../src/rag/retrieval.js';
import { getLocale } from '../../src/locale/index.js';
import { parseSiteConfig } from '../../src/site/config.js';

// /api/ai/site is what the widget reads. Its name and limits must be the ones the chat uses.

async function appWith(raw: Record<string, string>, sitePatch: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const env = parseEnv(raw);
  const explicit = presentEnvKeys(raw);
  const site = parseSiteConfig({ id: 'site-a', name: 'Site A', ...sitePatch });
  return buildApp({
    http: resolveHttp(env, site, explicit),
    adminConfig: resolveAdmin(env),
    storage: resolveStorage(env),
    site,
    retriever: {} as Retriever,
    chat: {} as ChatService,
    llm: { model: 'fake', health: async () => ({ ok: true, modelAvailable: true }) } as unknown as LlmClient,
    repository: {} as KnowledgeRepository,
    logger: false,
  });
}

describe('/api/ai/site (step 2.2: one name for the widget and the chat)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const getSite = async (instance: FastifyInstance) =>
    (await instance.inject({ method: 'GET', url: '/api/ai/site' })).json() as {
      name: string;
      branding: { title: string };
      limits: { maxMessageChars: number };
    };

  it('without ASSISTANT_SITE_NAME the site pack name is served', async () => {
    app = await appWith({});
    const body = await getSite(app);
    expect(body.name).toBe('Site A');
    expect(body.branding.title).toBe('Site A');
  });

  it('ASSISTANT_SITE_NAME set: the served name is the one the chat uses', async () => {
    // Changed in 2.2: this used to serve site.name while the chat used the env name.
    app = await appWith({ ASSISTANT_SITE_NAME: 'Env name' });
    const body = await getSite(app);
    expect(body.name).toBe('Env name');
    expect(body.branding.title).toBe('Env name');
  });

  it('a branding.title in the site pack still sets the widget title', async () => {
    app = await appWith({ ASSISTANT_SITE_NAME: 'Env name' }, { branding: { title: 'Pack title' } });
    const body = await getSite(app);
    expect(body.name).toBe('Env name');
    expect(body.branding.title).toBe('Pack title');
  });

  it('MAX_MESSAGE_CHARS set: the served limit is the effective one, not the site pack value', async () => {
    // Changed in 2.2: /api/ai/site used to serve limits.maxMessageChars from the site pack.
    app = await appWith({ MAX_MESSAGE_CHARS: '300' }, { limits: { maxMessageChars: 800 } });
    expect((await getSite(app)).limits.maxMessageChars).toBe(300);
  });

  it('MAX_MESSAGE_CHARS unset: the site pack limit is served', async () => {
    app = await appWith({}, { limits: { maxMessageChars: 800 } });
    expect((await getSite(app)).limits.maxMessageChars).toBe(800);
  });
});

interface UiBody {
  language: string;
  ui: {
    widget: Record<string, string>;
    page: Record<string, string>;
  };
}

const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;

describe('/api/ai/site ui texts (the widget and the standalone page read these)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const getUi = async (instance: FastifyInstance, url = '/api/ai/site'): Promise<UiBody> =>
    (await instance.inject({ method: 'GET', url })).json() as UiBody;

  it('without ?lang the UI is in the site language', async () => {
    app = await appWith({}, { locale: 'uk' });
    const body = await getUi(app);
    expect(body.language).toBe('uk');
    expect(body.ui.widget.title).toBe(getLocale('uk').widget.title);
    expect(body.ui.page.heading).toBe(getLocale('uk').page.heading);
    expect(body.ui.widget.title).toMatch(CYRILLIC);
  });

  it('?lang=en on a uk site gives English texts', async () => {
    app = await appWith({}, { locale: 'uk' });
    const body = await getUi(app, '/api/ai/site?lang=en');
    expect(body.language).toBe('en');
    expect(body.ui.widget.title).toBe(getLocale('en').widget.title);
    expect(body.ui.page.heading).toBe(getLocale('en').page.heading);
    expect(JSON.stringify(body.ui)).not.toMatch(CYRILLIC);
  });

  // The widget speaks the visitor's language, as the chat does: any language with texts.
  it('?lang=de gives German texts on a Ukrainian site; ?lang=ceb, with no texts, the site language', async () => {
    app = await appWith({}, { locale: 'uk' });
    expect((await getUi(app, '/api/ai/site?lang=de')).language).toBe('de');
    expect((await getUi(app, '/api/ai/site?lang=de')).ui.widget.title).toBe(getLocale('de').widget.title);
    expect((await getUi(app, '/api/ai/site?lang=ceb')).language).toBe('uk');
  });

  it('?lang=pl is used whether or not the site lists pl among its languages', async () => {
    app = await appWith({}, { locale: 'uk', languages: ['pl'] });
    expect((await getUi(app, '/api/ai/site?lang=pl')).language).toBe('pl');
    app = await appWith({}, { locale: 'uk' });
    expect((await getUi(app, '/api/ai/site?lang=pl')).language).toBe('pl');
  });

  it('a regional ?lang is matched by its primary subtag', async () => {
    app = await appWith({}, { locale: 'uk', languages: ['pl'] });
    expect((await getUi(app, '/api/ai/site?lang=pl-PL')).language).toBe('pl');
  });

  it('an English site returns no Cyrillic in ui by default, and Ukrainian texts when asked for them', async () => {
    app = await appWith({}, { locale: 'en' });
    const plain = await getUi(app);
    expect(plain.language).toBe('en');
    expect(JSON.stringify(plain.ui)).not.toMatch(CYRILLIC);
    const asked = await getUi(app, '/api/ai/site?lang=uk');
    expect(asked.language).toBe('uk');
    expect(asked.ui.widget.title).toBe(getLocale('uk').widget.title);
  });

  it('ignores a ?lang that is repeated, too long or empty', async () => {
    app = await appWith({}, { locale: 'uk' });
    expect((await getUi(app, '/api/ai/site?lang=en&lang=de')).language).toBe('uk');
    expect((await getUi(app, `/api/ai/site?lang=${'e'.repeat(17)}`)).language).toBe('uk');
    expect((await getUi(app, '/api/ai/site?lang=')).language).toBe('uk');
  });

  it('an sharp-tone site serves the persona page texts of the chosen language', async () => {
    app = await appWith({}, { locale: 'uk', chat: { tone: 'sharp' } });
    const body = await getUi(app);
    expect(body.ui.page.title).toBe("Асистент");
    expect(body.ui.page.heading).toBe(getLocale('uk').personas?.sharp?.page?.heading);
  });

  it('an sharp-tone site asked for English keeps the generic English page texts', async () => {
    app = await appWith({}, { locale: 'uk', chat: { tone: 'sharp' } });
    const body = await getUi(app, '/api/ai/site?lang=en');
    expect(body.ui.page.heading).toBe(getLocale('en').page.heading);
    expect(JSON.stringify(body.ui)).not.toMatch(CYRILLIC);
  });

  it('a polite-tone site serves the generic page texts', async () => {
    app = await appWith({}, { locale: 'uk', chat: { tone: 'polite' } });
    expect((await getUi(app)).ui.page.title).toBe(getLocale('uk').page.title);
  });
});

describe('/asystent is opt-in per site (pages.assistant)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('is not served for a site that does not turn the full-page assistant on', async () => {
    app = await appWith({});
    expect((await app.inject({ method: 'GET', url: '/asystent' })).statusCode).toBe(404);
  });

  it('is served as the assistant page when the site pack sets pages.assistant', async () => {
    app = await appWith({}, { pages: { assistant: true } });
    const res = await app.inject({ method: 'GET', url: '/asystent' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
  });
});
