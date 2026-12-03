import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_LANGUAGE, getLocale } from '../locale/index.js';

// Analytics of the real site must not receive visits from local testing.
const TRACKING = /(?:gtm|googletagmanager|google-analytics)/i;
const TRACKING_TAGS = /<(?:script|link)\b[^>]*>(?:\s*<\/script>)?/gi;

/**
 * Injected before </body> on every served page: the chat widget plus, when the site serves the
 * full-page assistant, an item with navLabel (the locale bundle's widget.navLabel, "AI асистент" in uk)
 * in the main navigation, added from JS so it works whatever the page's menu markup is. basePath is the
 * prefix the API is served under ('' or e.g. "/assistant"); it is checked before it reaches the markup.
 */
function widgetAndNav(basePath: string, assistantPage: boolean, navLabel: string): string {
  // The label is text from configuration: as a JS string literal with "<" escaped, it cannot close the script tag.
  const label = JSON.stringify(navLabel).replace(/</g, '\\u003c');
  const widget = `<script src="${basePath}/widget.js" defer></script>`;
  if (!assistantPage) return widget;
  return `${widget}
<script>
(function(){
  function add(){
    var menu=document.querySelector('.menu-inner');
    if(!menu||menu.querySelector('[data-ai-asystent]'))return;
    var li=document.createElement('li');
    li.className='menu-item';li.setAttribute('role','none');
    var a=document.createElement('a');
    a.className='menu-link';a.href='${basePath}/asystent';a.setAttribute('role','menuitem');
    a.setAttribute('data-ai-asystent','');a.textContent=${label};
    li.appendChild(a);menu.appendChild(li);
  }
  if(document.readyState!=='loading')add();else document.addEventListener('DOMContentLoaded',add);
})();
</script>`;
}

/**
 * Development helper: serves a local copy of the site (e.g. the mirror) with the chat widget
 * injected into every HTML page, so the assistant can be tested in the real page layout.
 * basePath is the sub-path the API is served under; the widget and the nav link point there.
 * navLabel is the text of the nav item; by default the widget.navLabel of the default language's bundle.
 */
export async function registerSiteRoutes(
  app: FastifyInstance,
  siteDir: string,
  basePath = '',
  assistantPage = false,
  navLabel = getLocale(DEFAULT_LANGUAGE).widget.navLabel,
): Promise<void> {
  if (basePath !== '' && !/^(\/[A-Za-z0-9._~-]+)+$/.test(basePath)) {
    throw new Error(`basePath "${basePath}" is not a plain path such as /assistant`);
  }
  const injected = widgetAndNav(basePath, assistantPage, navLabel);
  const root = resolve(siteDir);
  await app.register(fastifyStatic, { root, serve: false });

  app.get('/*', async (request, reply) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url, 'http://local').pathname);
    } catch {
      return reply.code(400).send('Bad request');
    }
    let file = resolve(join(root, path));
    if (file !== root && !file.startsWith(root + sep)) return reply.code(403).send('Forbidden');
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) return reply.code(404).type('text/html; charset=utf-8').send('<h1>404</h1>');

    if (!file.endsWith('.html')) return reply.sendFile(relative(root, file).split(sep).join('/'));

    const html = (await readFile(file, 'utf8'))
      .replace(TRACKING_TAGS, (tag) => (TRACKING.test(tag) ? '' : tag))
      .replace(/\sdata-gtm-id="[^"]*"/i, '')
      .replace(/<\/body>/i, `${injected}\n</body>`);
    return reply.type('text/html; charset=utf-8').send(html);
  });
}
