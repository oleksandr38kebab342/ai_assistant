import { afterEach, describe, expect, it } from 'vitest';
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

const encode = (s: string) => new TextEncoder().encode(s);
const TOKEN = '{"message":{"content":"ок"}}';
const DONE = '{"done":true,"message":{"content":"!"},"prompt_eval_count":1,"eval_count":1}';

/** A response whose stream yields one token and then stays open, holding the generation slot. */
const openStream = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encode(`${TOKEN}\n`));
      },
    }),
    { status: 200 },
  );

const realFetch = globalThis.fetch;

describe('OllamaClient concurrency', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('holds a slot for the length of a generation and frees it afterwards', async () => {
    globalThis.fetch = (async () => openStream()) as unknown as typeof fetch;
    const client = new QueuedLlm(new OllamaClient(base), { maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 0 });
    expect(client.load).toEqual({ active: 0, waiting: 0 });

    const generation = client.events([{ role: 'user', content: 'питання' }]);
    await generation.next();
    expect(client.load).toEqual({ active: 1, waiting: 0 });

    // Abandoning the stream (the visitor closed the tab) must release the slot.
    await generation.return(undefined as never);
    expect(client.load).toEqual({ active: 0, waiting: 0 });
  });

  // Without this the queue forms inside Ollama instead, where it outlives the request timeout.
  it('turns callers away once the queue is full', async () => {
    globalThis.fetch = (async () => openStream()) as unknown as typeof fetch;
    const client = new QueuedLlm(new OllamaClient(base), { maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 0 });

    const generation = client.events([{ role: 'user', content: 'перше' }]);
    await generation.next();

    await expect(complete(client, [{ role: 'user', content: 'друге' }])).rejects.toMatchObject({ kind: 'busy' });
    await generation.return(undefined as never);
  });

  it('queues within the limit rather than refusing', async () => {
    globalThis.fetch = (async () => openStream()) as unknown as typeof fetch;
    const client = new QueuedLlm(new OllamaClient(base), { maxConcurrent: 1, maxQueued: 1, queueTimeoutMs: 0 });

    const first = client.events([{ role: 'user', content: 'перше' }]);
    await first.next();
    const second = client.events([{ role: 'user', content: 'друге' }]);
    const pending = second.next();
    await new Promise((r) => setTimeout(r, 0));
    expect(client.load).toEqual({ active: 1, waiting: 1 });

    await first.return(undefined as never);
    await pending;
    expect(client.load.active).toBe(1);
    await second.return(undefined as never);
  });

  it('releases the slot when the request itself fails', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const client = new QueuedLlm(new OllamaClient(base), { maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 0 });

    await expect(complete(client, [{ role: 'user', content: 'питання' }])).rejects.toMatchObject({ kind: 'unavailable' });
    expect(client.load).toEqual({ active: 0, waiting: 0 });
  });

  it('completes normally and reports token counts', async () => {
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encode(`${TOKEN}\n${DONE}\n`));
            controller.close();
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const client = new QueuedLlm(new OllamaClient(base), { maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 0 });

    const completion = await complete(client, [{ role: 'user', content: 'питання' }]);
    expect(completion).toMatchObject({ promptTokens: 1, completionTokens: 1 });
    expect(completion.content).toContain('ок');
    expect(client.load).toEqual({ active: 0, waiting: 0 });
  });
});
