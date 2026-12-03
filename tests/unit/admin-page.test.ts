import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The file the server sends for GET /admin (src/app.ts).
const html = readFileSync(resolve('public/admin.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);

describe('admin page', () => {
  it('names no organisation: the site name and logo come from the site pack', () => {
    for (const word of ['ЧНУ', 'гуртож', 'студміст', 'інститут', 'університет']) {
      expect(html.toLowerCase()).not.toContain(word.toLowerCase());
    }
  });

  it('loads nothing from another host', () => {
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+stylesheet/i);
    expect(html).not.toMatch(/@import|fonts\.googleapis/i);
  });

  it('every inline script compiles', () => {
    expect(scripts.length).toBeGreaterThan(0);
    for (const body of scripts) expect(() => new Script(body)).not.toThrow();
  });

  it('has one section per menu entry, addressed by the hash', () => {
    for (const view of ['overview', 'questions', 'answers', 'links', 'files', 'quarantine', 'settings']) {
      expect(html).toContain(`id="view-${view}"`);
      expect(html).toContain(`href="#${view}"`);
    }
  });

  it('calls the API under the base path, with the session cookie', () => {
    expect(html).toContain("location.pathname.replace(/\\/admin\\/?$/, '')");
    expect(html).toContain("credentials: 'same-origin'");
    expect(html).toContain("'/api/admin/overview'");
  });

  it('reads the saved theme only inside try, since storage can throw', () => {
    const lines = html.split('\n').filter((line) => line.includes('localStorage.'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain('try');
  });
});
