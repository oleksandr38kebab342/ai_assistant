import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from '../../src/llm/errors.js';
import { QueuedLlm } from '../../src/llm/queue.js';
import type { ChatMessage, LlmBackend } from '../../src/llm/types.js';
import { OllamaClient } from '../../src/ollama/client.js';

const base = {
  baseUrl: 'http://ollama.invalid',
  model: 'm',
  timeoutMs: 5000,
  numCtx: 8192,
  maxTokens: 100,
  temperature: 0.2,
  keepAlive: '30m',
};

/** Collects a whole answer the way ChatService does: text joined, token counts from the last event. */
async function complete(llm: Pick<LlmBackend, 'events'>, messages: ChatMessage[]) {
  let content = '';
  let promptTokens = 0;
  let completionTokens = 0;
  for await (const e of llm.events(messages)) {
    content += e.text;
    if (e.done) {
      promptTokens = e.promptTokens;
      completionTokens = e.completionTokens;
    }
  }
  return { content: content.trim(), promptTokens, completionTokens };
}

const DONE = '{"done":true,"message":{"content":"ок"},"prompt_eval_count":1,"eval_count":1}\n';
const realFetch = globalThis.fetch;

/** Records every URL fetched and answers with the given body. */
function recordFetch(body: string | (() => string)): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    urls.push(String(url));
    if (typeof body === 'function') return new Response(body(), { status: 200 });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return urls;
}

describe('OllamaClient endpoint URLs', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // `new URL('/api/chat', base)` would drop the /ollama prefix; the reverse proxy then sees the wrong path.
  it('keeps a path prefix of the base URL', async () => {
    const urls = recordFetch(DONE);
    const client = new OllamaClient({ ...base, baseUrl: 'http://host.invalid/ollama' });
    await complete(client, [{ role: 'user', content: 'питання' }]);
    expect(urls).toEqual(['http://host.invalid/ollama/api/chat']);
  });

  it('joins the path without doubling a trailing slash on the base URL', async () => {
    const urls = recordFetch(DONE);
    const client = new OllamaClient({ ...base, baseUrl: 'http://host.invalid/ollama/' });
    await complete(client, [{ role: 'user', content: 'питання' }]);
    expect(urls).toEqual(['http://host.invalid/ollama/api/chat']);
  });

  it('probes the tags endpoint under the same prefix', async () => {
    const urls = recordFetch(JSON.stringify({ models: [{ name: 'm:latest' }] }));
    const client = new OllamaClient({ ...base, baseUrl: 'http://host.invalid/ollama' });
    const health = await client.health();
    expect(urls).toEqual(['http://host.invalid/ollama/api/tags']);
    expect(health).toEqual({ ok: true, modelAvailable: true });
  });
});

describe('OllamaClient stream parsing', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // A broken line used to surface as "Ollama is not reachable", which sent operators to the wrong fix.
  it('reports a malformed stream line as an unreadable answer, not as an unreachable server', async () => {
    recordFetch('<html>proxy error</html>\n');
    const client = new QueuedLlm(new OllamaClient({ ...base }), { maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 0 });

    const error = await complete(client, [{ role: 'user', content: 'питання' }]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'unavailable' });
    expect((error as Error).message).toContain('unreadable');
    expect((error as Error).message).not.toContain('not reachable');
    expect(client.load).toEqual({ active: 0, waiting: 0 });
  });

  it('still completes a stream whose valid lines are separated by blank lines', async () => {
    recordFetch(`\n${DONE}\n\n`);
    const client = new OllamaClient({ ...base });
    const completion = await complete(client, [{ role: 'user', content: 'питання' }]);
    expect(completion.content).toBe('ок');
  });
});
