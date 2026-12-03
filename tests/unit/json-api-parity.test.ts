import { describe, expect, it } from 'vitest';
import { sourceConfigSchema, type SourceConfig } from '../../src/config/knowledge.js';
import { UrlClassifier } from '../../src/knowledge/classifier.js';
import { loadJsonApiSource } from './support/loaders.js';
import { loaderContext, serve } from './support/fixtures.js';

type JsonApiSource = Extract<SourceConfig, { type: 'json-api' }>;

const LONG = 'Текст допису для перевірки довжини, достатній для індексації. ';

/** A json-api source on a local server that answers with one JSON array of items. */
async function loadItems(items: unknown[], rules: { pattern: string; type: 'article' }[] = []) {
  const server = await serve(() => ({ '/api/items': { type: 'application/json', body: JSON.stringify(items) } }));
  try {
    const source = sourceConfigSchema.parse({
      type: 'json-api',
      url: `${server.origin}/api/items`,
      delayMs: 0,
      timeoutMs: 5000,
      allowPrivateNetworks: true,
      fields: { id: 'id', title: 'title', text: 'body' },
    }) as JsonApiSource;
    const ctx = { ...loaderContext(), classifier: new UrlClassifier(rules, [], 'page') };
    return await loadJsonApiSource(source, ctx, () => undefined);
  } finally {
    await server.close();
  }
}

describe('json-api items keep what the loader gave them before the pipeline', () => {
  // Before the pipeline an item without a URL was classified by the URL rules applied to "/". A catch-all rule
  // therefore typed such items; the pipeline must not drop that rule for items that have no path.
  it('an item without a URL takes the type of a URL rule that matches the root path', async () => {
    const result = await loadItems([{ id: 7, title: 'Без посилання', body: LONG }], [{ pattern: '^/', type: 'article' }]);
    expect(result.documents).toEqual([expect.objectContaining({ source_type: 'article' })]);
  });

  it('an item with no title and no URL is titled by its id', async () => {
    const result = await loadItems([{ id: 7, body: LONG }]);
    expect(result.documents).toEqual([expect.objectContaining({ title: '7' })]);
  });
});
