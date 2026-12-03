import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEnv, presentEnvKeys } from '../../src/config/env.js';
import { knowledgeConfigSchema } from '../../src/config/knowledge.js';
import { describeOverrides, indexingConfig, isWeakToken, resolveConfig, resolveHttp } from '../../src/config/resolve.js';
import { parseSiteConfig } from '../../src/site/config.js';

/**
 * Inputs are passed explicitly, never read from process.env, so the results do not depend on the
 * developer's .env. The explicit-key set is derived from the same raw map as the values, which
 * is how the server gets it too.
 *
 * Step 2.2 rule: a key set in the environment wins over the site pack, even when it equals the
 * default; a key that is not set leaves the decision to the site pack. Tests marked "changed in
 * 2.2" pinned the step 2.1 behaviour before this rule and now assert the new one.
 */

const LOCAL_ORIGINS = ['http://localhost:8787', 'http://127.0.0.1:8787'];

const site = (patch: Record<string, unknown> = {}) => parseSiteConfig({ id: 'site-a', name: 'Site A', ...patch });
const knowledge = (patch: Record<string, unknown> = {}) =>
  knowledgeConfigSchema.parse({ sources: [{ type: 'files', path: './docs' }], ...patch });

/** Resolves with a raw env map, deriving the explicit keys from that same map. */
function resolve(raw: Record<string, string> = {}, sitePatch: Record<string, unknown> = {}, knowledgePatch: Record<string, unknown> = {}) {
  return resolveConfig(parseEnv(raw), site(sitePatch), knowledge(knowledgePatch), presentEnvKeys(raw));
}

function edge(raw: Record<string, string> = {}, sitePatch?: Record<string, unknown>) {
  return resolveHttp(parseEnv(raw), sitePatch === undefined ? undefined : site(sitePatch), presentEnvKeys(raw));
}

describe('explicit keys (step 2.2)', () => {
  it('counts a key whose value equals the default as set', () => {
    expect(presentEnvKeys({ TOP_K: '5', RATE_LIMIT_PER_MINUTE: '20' })).toEqual(new Set(['TOP_K', 'RATE_LIMIT_PER_MINUTE']));
  });

  it('ignores empty and whitespace-only values, as parsing does', () => {
    expect(presentEnvKeys({ TOP_K: '', CORS_ORIGINS: '   ', LLM_THINK: undefined })).toEqual(new Set());
  });

  it('ignores keys the schema does not know', () => {
    expect(presentEnvKeys({ SOME_OTHER_KEY: 'x', PATH: '/bin' })).toEqual(new Set());
  });
});

describe('names: one name for the chat and the widget (changed in 2.2)', () => {
  it('ASSISTANT_SITE_NAME set: the chat and /api/ai/site both use it', () => {
    // Changed in 2.2: the widget used to show site.name while the chat showed the env name.
    const config = resolve({ ASSISTANT_SITE_NAME: 'Chat name' });
    expect(config.siteName).toBe('Chat name');
    expect(edge({ ASSISTANT_SITE_NAME: 'Chat name' }, {}).siteName).toBe('Chat name');
  });

  it('ASSISTANT_SITE_NAME unset: both use site.name', () => {
    expect(resolve().siteName).toBe('Site A');
    expect(edge({}, {}).siteName).toBe('Site A');
  });

  it('ASSISTANT_SITE_NAME empty counts as unset', () => {
    expect(resolve({ ASSISTANT_SITE_NAME: '' }).siteName).toBe('Site A');
  });

  it('without a site pack the edge name is the env name or undefined', () => {
    expect(edge({ ASSISTANT_SITE_NAME: 'Chat name' }, undefined).siteName).toBe('Chat name');
    expect(edge({}, undefined).siteName).toBeUndefined();
  });
});

describe('tone (unchanged in 2.2: an explicit env value already won)', () => {
  it('ASSISTANT_TONE set: env wins', () => {
    expect(resolve({ ASSISTANT_TONE: 'sharp' }, { chat: { tone: 'polite' } }).chat.tone).toBe('sharp');
  });

  it('ASSISTANT_TONE unset: the site pack decides', () => {
    expect(resolve({}, { chat: { tone: 'sharp' } }).chat.tone).toBe('sharp');
    expect(resolve().chat.tone).toBe('polite');
  });
});

describe('locale (no env key: the site pack decides)', () => {
  it('comes from the site pack, knowledge.defaultLanguage does not touch it', () => {
    expect(resolve({}, { locale: 'uk-UA' }, { defaultLanguage: 'en' }).chat.locale).toBe('uk-UA');
  });
});

describe('default document language (the site pack decides when there is one)', () => {
  const storage = { manualDir: '/data/manual' };

  it('without a site locale, keeps knowledge.defaultLanguage', () => {
    expect(indexingConfig(knowledge({ defaultLanguage: 'en' }), storage).defaultLanguage).toBe('en');
  });

  it('with a site locale, the site language replaces knowledge.defaultLanguage', () => {
    expect(indexingConfig(knowledge({ defaultLanguage: 'uk' }), storage, 'en').defaultLanguage).toBe('en');
  });

  it('takes the primary subtag of a regional site locale', () => {
    expect(indexingConfig(knowledge({ defaultLanguage: 'uk' }), storage, 'en-GB').defaultLanguage).toBe('en');
  });

  it('still resolves manualDir from storage', () => {
    expect(indexingConfig(knowledge(), storage, 'en').manualDir).toBe('/data/manual');
  });
});

describe('rate limit (changed in 2.2)', () => {
  it('RATE_LIMIT_PER_MINUTE set: env wins over the site pack', () => {
    expect(edge({ RATE_LIMIT_PER_MINUTE: '5' }, { limits: { requestsPerMinute: 30 } }).rateLimits.chat).toBe(5);
  });

  it('RATE_LIMIT_PER_MINUTE set to the default still wins over the site pack', () => {
    expect(edge({ RATE_LIMIT_PER_MINUTE: '20' }, { limits: { requestsPerMinute: 30 } }).rateLimits.chat).toBe(20);
  });

  it('RATE_LIMIT_PER_MINUTE unset: the site pack decides', () => {
    expect(edge({}, { limits: { requestsPerMinute: 30 } }).rateLimits.chat).toBe(30);
  });

  it('without a site pack the env value (or its default) is used', () => {
    expect(edge({ RATE_LIMIT_PER_MINUTE: '5' }, undefined).rateLimits.chat).toBe(5);
    expect(edge({}, undefined).rateLimits.chat).toBe(20);
  });
});

describe('max message chars (changed in 2.2)', () => {
  it('MAX_MESSAGE_CHARS set: env wins over the site pack', () => {
    expect(edge({ MAX_MESSAGE_CHARS: '300' }, { limits: { maxMessageChars: 800 } }).maxMessageChars).toBe(300);
  });

  it('MAX_MESSAGE_CHARS set to the default still wins over the site pack', () => {
    expect(edge({ MAX_MESSAGE_CHARS: '1000' }, { limits: { maxMessageChars: 800 } }).maxMessageChars).toBe(1000);
  });

  it('MAX_MESSAGE_CHARS unset: the site pack decides', () => {
    expect(edge({}, { limits: { maxMessageChars: 800 } }).maxMessageChars).toBe(800);
  });

  it('without a site pack the env value (or its default) is used', () => {
    expect(edge({ MAX_MESSAGE_CHARS: '300' }, undefined).maxMessageChars).toBe(300);
    expect(edge({}, undefined).maxMessageChars).toBe(1000);
  });
});

describe('CORS (changed in 2.2)', () => {
  it('CORS_ORIGINS set: it replaces the site list', () => {
    expect(edge({ CORS_ORIGINS: 'https://env.example' }, { widget: { allowedOrigins: ['https://site.example'] } }).corsOrigins)
      .toEqual(['https://env.example']);
  });

  it('CORS_ORIGINS set to the local default still wins over the site list', () => {
    expect(edge({ CORS_ORIGINS: LOCAL_ORIGINS.join(',') }, { widget: { allowedOrigins: ['https://site.example'] } }).corsOrigins)
      .toEqual(LOCAL_ORIGINS);
  });

  it('CORS_ORIGINS unset and the site lists origins: only the site origins, localhost is gone', () => {
    expect(edge({}, { widget: { allowedOrigins: ['https://site.example'] } }).corsOrigins).toEqual(['https://site.example']);
  });

  it('CORS_ORIGINS unset and the site list empty: the local development origins', () => {
    // Kept on purpose: with nothing set anywhere, local development keeps working as before.
    expect(edge({}, {}).corsOrigins).toEqual(LOCAL_ORIGINS);
  });

  it('without a site pack the env value (or its default) is used', () => {
    expect(edge({}, undefined).corsOrigins).toEqual(LOCAL_ORIGINS);
    expect(edge({ CORS_ORIGINS: 'https://env.example, https://other.example' }, undefined).corsOrigins)
      .toEqual(['https://env.example', 'https://other.example']);
  });

  it('CLIENT_MAX_INFLIGHT reaches the edge for every provider (unchanged in 2.2)', () => {
    expect(edge({ CLIENT_MAX_INFLIGHT: '2' }, undefined).maxInFlightPerClient).toBe(2);
    expect(edge({}, undefined).maxInFlightPerClient).toBe(1);
  });
});

describe('topK (changed in 2.2)', () => {
  it('TOP_K set: env wins over the site pack', () => {
    expect(resolve({ TOP_K: '3' }, { retrieval: { topK: 8 } }).retrieval.topK).toBe(3);
  });

  it('TOP_K set to the default still wins over the site pack', () => {
    expect(resolve({ TOP_K: '5' }, { retrieval: { topK: 8 } }).retrieval.topK).toBe(5);
  });

  it('TOP_K unset: the site pack decides', () => {
    expect(resolve({}, { retrieval: { topK: 8 } }).retrieval.topK).toBe(8);
  });
});

describe('contextChunks (changed in 2.2: CONTEXT_CHUNKS was never read)', () => {
  it('CONTEXT_CHUNKS set: env wins over the site pack', () => {
    expect(resolve({ CONTEXT_CHUNKS: '2' }, { retrieval: { contextChunks: 4 } }).retrieval.contextChunks).toBe(2);
  });

  it('CONTEXT_CHUNKS set to the default still wins over the site pack', () => {
    expect(resolve({ CONTEXT_CHUNKS: '3' }, { retrieval: { contextChunks: 4 } }).retrieval.contextChunks).toBe(3);
  });

  it('CONTEXT_CHUNKS unset: the site pack decides, default 3', () => {
    expect(resolve({}, { retrieval: { contextChunks: 4 } }).retrieval.contextChunks).toBe(4);
    expect(resolve().retrieval.contextChunks).toBe(3);
  });

  it('CONTEXT_CHUNKS takes the same range as the site pack, 1 to 10', () => {
    expect(() => parseEnv({ CONTEXT_CHUNKS: '0' })).toThrow(/CONTEXT_CHUNKS/);
    expect(() => parseEnv({ CONTEXT_CHUNKS: '11' })).toThrow(/CONTEXT_CHUNKS/);
    expect(parseEnv({ CONTEXT_CHUNKS: '10' }).CONTEXT_CHUNKS).toBe(10);
  });
});

describe('hybrid / dense (changed in 2.2: the site pack can now decide in both directions)', () => {
  it('RETRIEVAL_MODE set to hybrid wins over site hybrid=false', () => {
    // Changed in 2.2: the site pack used to win only toward dense.
    expect(resolve({ RETRIEVAL_MODE: 'hybrid' }, { retrieval: { hybrid: false } }).retrieval.mode).toBe('hybrid');
  });

  it('RETRIEVAL_MODE set to dense wins over site hybrid=true', () => {
    expect(resolve({ RETRIEVAL_MODE: 'dense' }, { retrieval: { hybrid: true } }).retrieval.mode).toBe('dense');
  });

  it('RETRIEVAL_MODE unset: site hybrid=false gives dense', () => {
    expect(resolve({}, { retrieval: { hybrid: false } }).retrieval.mode).toBe('dense');
  });

  it('RETRIEVAL_MODE unset: site hybrid=true gives hybrid', () => {
    expect(resolve({}, { retrieval: { hybrid: true } }).retrieval.mode).toBe('hybrid');
  });
});

describe('manualDir (changed in 2.2: one value for the admin panel, questions and indexing)', () => {
  it('MANUAL_DIR set: one value for the admin panel, the questions and a full index', () => {
    const config = resolve({ MANUAL_DIR: './admin-manual' }, {}, { manualDir: './index-manual' });
    expect(config.storage.manualDir).toBe('./admin-manual');
    expect(config.storage.questionsDir).toBe(join('./admin-manual', 'questions'));
  });

  it('MANUAL_DIR set to the default still wins over a knowledge file that names another folder', () => {
    expect(resolve({ MANUAL_DIR: './data/manual' }, {}, { manualDir: './index-manual' }).storage.manualDir).toBe('./data/manual');
  });
});

describe('storage paths come from the environment only (changed in 2.7: knowledge.manualDir no longer decides)', () => {
  // Step 2.7 decision: manualDir and quarantineDir are storage settings, not knowledge. The knowledge
  // file had its own copy, the wizard rewrites that file with the default, and the manual records then
  // silently moved to another folder. Those fields are gone from the knowledge schema.
  it('MANUAL_DIR unset: the env default applies and knowledge.manualDir is ignored', () => {
    expect(resolve({}, {}, { manualDir: './index-manual' }).storage.manualDir).toBe('./data/manual');
  });

  it('a rewritten knowledge file leaves the storage slice where it was', () => {
    const env = { MANUAL_DIR: './admin-manual', QUARANTINE_DIR: './env-q' };
    const before = resolve(env, {}, {});
    const after = resolve(env, {}, { manualDir: './old-index', quarantineDir: './old-q' });
    expect(after.storage).toEqual(before.storage);
    expect(after.storage.manualDir).toBe('./admin-manual');
  });
});

describe('quarantineDir (changed in 2.7: knowledge.quarantineDir is no longer read)', () => {
  it('QUARANTINE_DIR set: env wins', () => {
    expect(resolve({ QUARANTINE_DIR: './env-q' }, {}, { quarantineDir: './k-quarantine' }).storage.quarantineDir).toBe('./env-q');
  });

  it('QUARANTINE_DIR unset: the env default, and knowledge.quarantineDir is ignored', () => {
    expect(resolve({}, {}, { quarantineDir: './k-quarantine' }).storage.quarantineDir).toBe('./data/quarantine');
  });

  it('neither set: the env default', () => {
    expect(resolve().storage.quarantineDir).toBe('./data/quarantine');
  });
});

describe('unchanged in 2.2: values that have one source', () => {
  it('config paths: SITE_CONFIG and KNOWLEDGE_CONFIG default to the working directory', () => {
    const config = resolve();
    expect(config.storage.siteConfig).toBe('./site.config.json');
    expect(config.storage.knowledgeConfig).toBe('./knowledge.config.json');
  });

  it('config paths: values from env are passed through', () => {
    const config = resolve({ SITE_CONFIG: './s.json', KNOWLEDGE_CONFIG: './k.json' });
    expect(config.storage.siteConfig).toBe('./s.json');
    expect(config.storage.knowledgeConfig).toBe('./k.json');
  });

  it('admin email: the default is admin@localhost (an explicit value is covered in auth-policy.test.ts)', () => {
    expect(resolve().auth.adminEmail).toBe('admin@localhost');
  });

  it('the provider follows LLM_PROVIDER', () => {
    expect(resolve().provider).toBe('ollama');
    expect(resolve({ LLM_PROVIDER: 'openai', LLM_BASE_URL: 'http://localhost:8000' }).provider).toBe('openai');
  });

  it('the chat budget uses LLM_NUM_CTX and LLM_MAX_TOKENS for both providers', () => {
    const config = resolve({ LLM_PROVIDER: 'openai', LLM_BASE_URL: 'http://localhost:8000' });
    expect(config.chat).toMatchObject({ numCtx: 8192, maxAnswerTokens: 700 });
  });

  it('history: message cap and TTL in milliseconds', () => {
    expect(resolve().history).toEqual({ maxMessages: 10, ttlMs: 3_600_000 });
  });

  it('indexing: chunk size and overlap from env, PDF pages from knowledge, OCR only when enabled', () => {
    const enabled = resolve({ CHUNK_SIZE: '300', CHUNK_OVERLAP: '40' }, {}, { documents: { maxPages: 50, ocr: { enabled: true } } });
    expect(enabled.indexing).toMatchObject({ chunkSize: 300, chunkOverlap: 40, pdfMaxPages: 50 });
    expect(enabled.indexing.ocr).toMatchObject({ enabled: true, languages: 'ukr+eng' });

    const plain = resolve();
    expect(plain.indexing).toMatchObject({ chunkSize: 450, chunkOverlap: 80, pdfMaxPages: 150 });
    expect(plain.indexing.ocr).toBeUndefined();
  });
});

describe('isWeakToken (moved from server.ts, behaviour unchanged)', () => {
  it('accepts a 32-character token with many distinct characters', () => {
    expect(isWeakToken('Qf7vK2mZp9xT4wLr8bNc3hYs6dJe1uAg')).toBe(false);
  });

  it('rejects a token shorter than 32 characters', () => {
    expect(isWeakToken('Qf7vK2mZp9xT4wLr8bNc3hYs6dJe1u')).toBe(true);
    expect(isWeakToken('')).toBe(true);
  });

  it('rejects a token with fewer than ten distinct characters', () => {
    expect(isWeakToken('abcdefgh'.repeat(5))).toBe(true);
  });

  it('rejects a digits-only token that has enough distinct digits to pass the diversity check', () => {
    expect(isWeakToken('0123456789'.repeat(4))).toBe(true);
  });

});

describe('describeOverrides: env keys that replace a different site-pack value are named (step 2.7)', () => {
  // The server logs these at start. A key that equals the pack is silent; an unset key is silent.
  const overrides = (raw: Record<string, string>, sitePatch: Record<string, unknown> = {}) =>
    describeOverrides(parseEnv(raw), site(sitePatch), presentEnvKeys(raw));

  it('a key set to a different value is listed, naming the key and both values', () => {
    const lines = overrides({ TOP_K: '3' }, { retrieval: { topK: 8 } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^TOP_K: /);
    expect(lines[0]).toContain('"3"');
    expect(lines[0]).toContain('"8"');
  });

  it('a key set to the same value as the pack is not listed', () => {
    expect(overrides({ TOP_K: '8' }, { retrieval: { topK: 8 } })).toEqual([]);
  });

  it('a key that is not set is not listed, even when the pack differs from the default', () => {
    expect(overrides({}, { retrieval: { topK: 8 } })).toEqual([]);
  });

  it('a string key from the env is listed with its site value', () => {
    const lines = overrides({ ASSISTANT_SITE_NAME: 'Інший' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ASSISTANT_SITE_NAME');
    expect(lines[0]).toContain('"Інший"');
    expect(lines[0]).toContain('"Site A"');
  });

  it('several keys are listed in one pass, the matching ones only', () => {
    const lines = overrides({ TOP_K: '3', RATE_LIMIT_PER_MINUTE: '5', CONTEXT_CHUNKS: '3' }, { retrieval: { topK: 8, contextChunks: 3 }, limits: { requestsPerMinute: 20 } });
    expect(lines.map((l) => l.split(':')[0]).sort()).toEqual(['RATE_LIMIT_PER_MINUTE', 'TOP_K']);
  });

  it('CORS_ORIGINS that differs from the pack origins is listed; an empty pack list is never overridden', () => {
    expect(overrides({ CORS_ORIGINS: 'https://a.test' }, { widget: { allowedOrigins: ['https://b.test'] } })).toHaveLength(1);
    expect(overrides({ CORS_ORIGINS: 'https://a.test' })).toEqual([]);
  });

  it('without a site pack there is nothing to override', () => {
    expect(describeOverrides(parseEnv({ TOP_K: '3' }), undefined, presentEnvKeys({ TOP_K: '3' }))).toEqual([]);
  });
});

describe('chat languages', () => {
  it('starts with the site language and answers English and every other known language too', () => {
    const languages = resolve({}, { locale: 'uk-UA' }).chat.languages;
    expect(languages.slice(0, 2)).toEqual(['uk', 'en']);
    expect(languages).toEqual(expect.arrayContaining(['pl', 'de', 'fr', 'es']));
    expect(languages).not.toContain('ru');
  });

  it('puts the site pack languages right after the site language', () => {
    expect(resolve({}, { locale: 'uk', languages: ['de', 'pl'] }).chat.languages.slice(0, 4)).toEqual(['uk', 'de', 'pl', 'en']);
  });
});
