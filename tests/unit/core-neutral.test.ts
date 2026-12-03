import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { QdrantClient } from '@qdrant/js-client-rest';
import { parseEnv } from '../../src/config/env.js';
import { configuredCollection, LEGACY_COLLECTION } from '../../src/qdrant/collection.js';
import { SESSION_COOKIE, sessionCookieName, startSession, type SessionStore } from '../../src/auth/session.js';
import { DEFAULT_USER_AGENT } from '../../src/http/outbound.js';

/** A Qdrant client that knows only these collections and no aliases. */
function qdrant(collections: string[]): QdrantClient {
  return {
    getAliases: async () => ({ aliases: [] }),
    collectionExists: async (name: string) => ({ exists: collections.includes(name) }),
  } as unknown as QdrantClient;
}

describe('collection: the neutral default, with the legacy index still found', () => {
  it('uses the default name when it exists', async () => {
    expect(await configuredCollection(qdrant(['site_knowledge', LEGACY_COLLECTION]), 'site_knowledge', 'site_knowledge')).toEqual({ name: 'site_knowledge', legacy: false });
  });

  it('falls back to the legacy collection only when the default is missing and the legacy one exists', async () => {
    expect(await configuredCollection(qdrant([LEGACY_COLLECTION]), 'site_knowledge', 'site_knowledge')).toEqual({ name: LEGACY_COLLECTION, legacy: true });
    expect(await configuredCollection(qdrant([]), 'site_knowledge', 'site_knowledge')).toEqual({ name: 'site_knowledge', legacy: false });
  });

  it('never replaces a name that is not the default (an explicit or site-id collection)', async () => {
    expect(await configuredCollection(qdrant([LEGACY_COLLECTION]), 'site-a_knowledge', 'site_knowledge')).toEqual({ name: 'site-a_knowledge', legacy: false });
  });
});

describe('session cookie: neutral name and the Secure flag', () => {
  it('is named assistant_session, per instance assistant_session_<id>', () => {
    expect(SESSION_COOKIE).toBe('assistant_session');
    expect(sessionCookieName()).toBe('assistant_session');
    expect(sessionCookieName('site-a')).toBe('assistant_session_site-a');
  });

  it('COOKIE_SECURE defaults to auto; true/false/1/0 still work', () => {
    expect(parseEnv({}).COOKIE_SECURE).toBe('auto');
    expect(parseEnv({ COOKIE_SECURE: 'true' }).COOKIE_SECURE).toBe(true);
    expect(parseEnv({ COOKIE_SECURE: '0' }).COOKIE_SECURE).toBe(false);
  });

  const setCookie = (secure: boolean | 'auto', protocol: 'http' | 'https'): string => {
    let header = '';
    const reply = { request: { protocol }, header: (_name: string, value: string) => { header = value; } };
    const sessions = { create: () => ({ token: 't' }) } as unknown as SessionStore;
    startSession(reply as never, sessions, 'u1', { name: SESSION_COOKIE, path: '/', ttlHours: 1, secure });
    return header;
  };

  it('auto sets Secure over HTTPS and leaves it off over plain HTTP; true/false are fixed', () => {
    expect(setCookie('auto', 'https')).toContain('; Secure');
    expect(setCookie('auto', 'http')).not.toContain('Secure');
    expect(setCookie(true, 'http')).toContain('; Secure');
    expect(setCookie(false, 'https')).not.toContain('Secure');
  });
});

describe('neutral crawler identity', () => {
  it('has one default user agent without the old brand', () => {
    expect(DEFAULT_USER_AGENT).toBe('Mozilla/5.0 (compatible; SiteAssistantBot/1.0)');
    for (const file of ['src/config/knowledge.ts', 'src/site/scan.ts', 'src/http/outbound.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/Minoru/i);
    }
  });
});

describe('widget styles under a strict host CSP', () => {
  const source = readFileSync('public/widget.js', 'utf8');

  it('puts its CSS into a constructed stylesheet, with a <style> element only as the fallback', () => {
    expect(source).toContain('adoptedStyleSheets');
    expect(source).toContain('replaceSync');
    expect(source).not.toContain("'<style>'");
  });
});
