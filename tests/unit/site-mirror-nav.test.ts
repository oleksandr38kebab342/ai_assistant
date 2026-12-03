import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerSiteRoutes } from '../../src/http/site.js';

// The local site copy gets the widget on every page; the "AI асистент" menu item only when the site
// serves /asystent, otherwise the item leads to a 404.
describe('served site copy', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function served(assistantPage: boolean, navLabel?: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'site-copy-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<html><body><ul class="menu-inner"></ul></body></html>', 'utf8');
    const app = Fastify({ logger: false });
    await registerSiteRoutes(app, dir, '', assistantPage, navLabel);
    try {
      return (await app.inject({ method: 'GET', url: '/' })).body;
    } finally {
      await app.close();
    }
  }

  it('adds the widget and no assistant menu item when the site has no /asystent', async () => {
    const body = await served(false);
    expect(body).toContain('/widget.js');
    expect(body).not.toContain('/asystent');
  });

  it('adds the assistant menu item when the site serves /asystent', async () => {
    expect(await served(true)).toContain("a.href='/asystent'");
  });

  it('labels the menu item with the default language nav label when none is given', async () => {
    expect(await served(true)).toContain('a.textContent="AI асистент"');
  });

  it('writes a configured nav label as an escaped JS string, so it cannot close the script tag', async () => {
    const body = await served(true, 'Asystent "AI" </script>');
    expect(body).toContain('a.textContent="Asystent \\"AI\\" \\u003c/script>"');
    expect(body).not.toContain('Asystent "AI" </script>');
  });
});
