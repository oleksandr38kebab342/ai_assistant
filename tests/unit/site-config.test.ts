import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSiteConfig, parseSiteConfig } from '../../src/site/config.js';

describe('site config', () => {
  it('fills defaults for a minimal site', () => {
    const site = parseSiteConfig({ id: 'my-site', name: 'My Site' });
    expect(site).toMatchObject({
      schemaVersion: 1,
      id: 'my-site',
      name: 'My Site',
      locale: 'uk',
      chat: { tone: 'polite', maxWords: 120 },
      retrieval: { topK: 5, contextChunks: 3, hybrid: true },
      limits: { requestsPerMinute: 20, maxMessageChars: 1000 },
      pages: { assistant: false },
    });
    expect(site.branding.color).toBe('#1f5fae');
    expect(site.branding.position).toBe('right');
  });

  it('keeps explicit values and validates the id', () => {
    const site = parseSiteConfig({
      id: 'shop-en',
      name: 'Shop',
      locale: 'en-US',
      chat: { tone: 'sharp', maxWords: 80 },
      retrieval: { topK: 8, contextChunks: 4, hybrid: false },
      branding: { color: '#112233', position: 'left' },
    });
    expect(site.locale).toBe('en-US');
    expect(site.chat.maxWords).toBe(80);
    expect(site.retrieval.hybrid).toBe(false);
    expect(site.branding.position).toBe('left');
    expect(() => parseSiteConfig({ id: 'Bad Id', name: 'X' })).toThrow(/Invalid site config/);
  });

  it('loads the repository site pack', () => {
    const site = loadSiteConfig('site.config.json');
    expect(site.id).toBe('institute-chnu');
    expect(site.name).toBe("Асистент інституту");
    expect(site.chat.tone).toBe('polite');
  });

  it('reads a site pack from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-config-'));
    try {
      const file = join(dir, 'site.json');
      writeFileSync(file, JSON.stringify({ id: 'from-disk', name: 'From Disk' }), 'utf8');
      expect(loadSiteConfig(file).id).toBe('from-disk');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('site config: languages', () => {
  it('defaults to no extra languages, which means the site language plus English', () => {
    expect(parseSiteConfig({ id: 'my-site', name: 'My Site' }).languages).toEqual([]);
  });

  it('accepts language tags and rejects anything else', () => {
    expect(parseSiteConfig({ id: 'my-site', name: 'My Site', languages: ['de', 'pl-PL'] }).languages).toEqual(['de', 'pl-PL']);
    expect(() => parseSiteConfig({ id: 'my-site', name: 'My Site', languages: ['German'] })).toThrow(/languages/);
  });
});
