import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { LlmError } from '../../src/llm/errors.js';
import { OpenAiClient } from '../../src/llm/openai.js';
import { selectLlm } from '../../src/llm/select.js';
import type { ChatMessage, LlmBackend } from '../../src/llm/types.js';

/** Collects a whole answer the way ChatService does: text joined, token counts from the last event. */
async function complete(llm: Pick<LlmBackend, 'events'>, messages: ChatMessage[], signal?: AbortSignal) {
  let content = '';
  let promptTokens = 0;
  let completionTokens = 0;
  for await (const e of llm.events(messages, signal)) {
    content += e.text;
    if (e.done) {
      promptTokens = e.promptTokens;
      completionTokens = e.completionTokens;
    }
  }
  return { content: content.trim(), promptTokens, completionTokens };
}

const encode = (s: string) => new TextEncoder().encode(s);

/** An SSE response that sends the given chunks and then closes the stream. */
const sseResponse = (parts: string[], status = 200): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(encode(part));
        controller.close();
      },
    }),
    { status, headers: { 'content-type': 'text/event-stream' } },
  );

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const chatSse = (): Response =>
  sseResponse([
    'data: {"choices":[{"delta":{"content":"При"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"віт"}}]}\n\n',
    'data: [DONE]\n\n',
  ]);

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('OpenAiClient.events', () => {
  it('streams delta content and ends with the Ollama-shaped done event', async () => {
    globalThis.fetch = (async () => chatSse()) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'my-model' });

    const tokens: string[] = [];
    const events: { text: string; done: boolean }[] = [];
    for await (const event of client.events([{ role: 'user', content: 'привіт' }])) {
      events.push(event);
      if (event.text) tokens.push(event.text);
    }

    expect(tokens.join('')).toBe('Привіт');
    expect(events.at(-1)).toEqual({ text: '', done: true, promptTokens: 0, completionTokens: 0 });
  });

  it('carries prompt/completion token counts when the server reports usage', async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Гаразд"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n',
        'data: [DONE]\n\n',
      ])) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'm' });

    const completion = await complete(client, [{ role: 'user', content: 'так?' }]);
    expect(completion).toEqual({ content: 'Гаразд', promptTokens: 7, completionTokens: 3 });
  });

  it('posts the documented URL, body, and Bearer header', async () => {
    let url = '';
    let init: RequestInit | undefined;
    globalThis.fetch = (async (input: string | URL | Request, options?: RequestInit) => {
      url = String(input);
      init = options;
      return chatSse();
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid/', apiKey: 'sk-test', model: 'my-model' });

    for await (const _event of client.events([{ role: 'user', content: 'привіт' }], { temperature: 0.1, numPredict: 42 })) {
      // drain the stream
    }

    expect(url).toBe('http://llm.invalid/v1/chat/completions');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test');
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'my-model',
      messages: [{ role: 'user', content: 'привіт' }],
      stream: true,
      temperature: 0.1,
      max_tokens: 42,
    });
  });

  it('omits Authorization when no API key is set', async () => {
    let init: RequestInit | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, options?: RequestInit) => {
      init = options;
      return chatSse();
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'm' });

    await complete(client, [{ role: 'user', content: 'привіт' }]);
    expect(new Headers(init?.headers).get('authorization')).toBeNull();
  });

  it('does not duplicate /v1 when the base URL already ends with it', async () => {
    let url = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      url = String(input);
      return chatSse();
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'https://openrouter.ai/api/v1', model: 'm' });

    await complete(client, [{ role: 'user', content: 'привіт' }]);
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('throws an LlmError with the status and a 300-character body snippet on non-2xx', async () => {
    globalThis.fetch = (async () => new Response('x'.repeat(500), { status: 404 })) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'm' });

    const error = (await complete(client, [{ role: 'user', content: 'привіт' }]).catch((e: unknown) => e)) as LlmError;
    expect(error).toBeInstanceOf(LlmError);
    expect(error.status).toBe(404);
    expect(error.message).toContain('HTTP 404');
    expect(error.message).toContain('x'.repeat(300));
    expect(error.message).not.toContain('x'.repeat(301));
  });

  it('respects an AbortSignal passed as the second argument', async () => {
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new DOMException('Aborted', 'AbortError');
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'm' });
    const controller = new AbortController();
    controller.abort();

    await expect(complete(client, [{ role: 'user', content: 'привіт' }], controller.signal)).rejects.toMatchObject({
      kind: 'aborted',
    });
  });
});

describe('OpenAiClient.health', () => {
  it('reports reachable and model_available when /v1/models lists the model', async () => {
    let url = '';
    globalThis.fetch = (async (input: string | URL | Request) => {
      url = String(input);
      return jsonResponse({ data: [{ id: 'my-model' }] });
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid/', model: 'my-model' });

    const health = await client.health();
    expect(url).toBe('http://llm.invalid/v1/models');
    expect(health).toMatchObject({ ok: true, modelAvailable: true });
    expect(health.models).toEqual(['my-model']);
  });

  it('reports model_available false when the list lacks the model', async () => {
    globalThis.fetch = (async () => jsonResponse({ data: [{ id: 'some-other-model' }] })) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'my-model' });

    expect(await client.health()).toMatchObject({ ok: true, modelAvailable: false });
  });

  it('accepts an org-prefixed model id as a suffix match', async () => {
    globalThis.fetch = (async () => jsonResponse({ data: [{ id: 'org/my-model' }] })) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'my-model' });

    expect(await client.health()).toMatchObject({ ok: true, modelAvailable: true });
  });

  it('reports not reachable on a non-2xx /v1/models response', async () => {
    globalThis.fetch = (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', model: 'my-model' });

    expect(await client.health()).toMatchObject({ ok: false, modelAvailable: false });
  });
});

describe('OpenAiClient versionedBase and extraBody', () => {
  it('with versionedBase the paths are <base>/chat/completions and <base>/models, without /v1', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input).endsWith('/models') ? jsonResponse({ data: [{ id: 'g' }] }) : chatSse();
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'g',
      versionedBase: true,
    });

    await complete(client, [{ role: 'user', content: 'привіт' }]);
    const health = await client.health();
    expect(urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
    ]);
    expect(health).toMatchObject({ ok: true, modelAvailable: true });
  });

  it('merges extraBody into the chat request body, and it cannot override model, messages or stream', async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return chatSse();
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({
      baseUrl: 'http://llm.invalid',
      model: 'my-model',
      versionedBase: true,
      extraBody: { reasoning_effort: 'minimal', model: 'other', stream: false, messages: [] },
    });

    await complete(client, [{ role: 'user', content: 'привіт' }]);
    expect(body).toEqual({
      reasoning_effort: 'minimal',
      model: 'my-model',
      messages: [{ role: 'user', content: 'привіт' }],
      stream: true,
    });
  });
});

describe('OpenAiClient errors never carry the API key', () => {
  const KEY = 'sk-secret-key-123';

  it('an HTTP error from a keyed client does not repeat the key', async () => {
    globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', apiKey: KEY, model: 'm' });

    const error = (await complete(client, [{ role: 'user', content: 'привіт' }]).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('HTTP 401');
    expect(error.message).not.toContain(KEY);
  });

  it('a network error from a keyed client does not repeat the key', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const client = new OpenAiClient({ baseUrl: 'http://llm.invalid', apiKey: KEY, model: 'm' });

    const error = (await complete(client, [{ role: 'user', content: 'привіт' }]).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(LlmError);
    expect(error.message).not.toContain(KEY);
  });
});

describe('selectLlm', () => {
  it('defaults to Ollama without touching the network', () => {
    const llm = selectLlm(parseEnv({}));
    expect(llm.model).toBe('qwen3:4b-instruct');
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });

  it('builds only the local link without fallback keys', () => {
    const links = selectLlm(parseEnv({})).status().links;
    expect(links).toMatchObject([{ id: 'local', name: 'Локальна модель', model: 'qwen3:4b-instruct', cloud: false }]);
  });

  it('adds a Gemini link when GEMINI_API_KEY is set, and DeepSeek after it when DEEPSEEK_API_KEY is set', () => {
    const gemini = selectLlm(parseEnv({ GEMINI_API_KEY: 'g-key' })).status().links.map((l) => l.id);
    expect(gemini).toEqual(['local', 'gemini']);

    const both = selectLlm(parseEnv({ DEEPSEEK_API_KEY: 'd-key', GEMINI_API_KEY: 'g-key' })).status().links;
    expect(both).toMatchObject([
      { id: 'local', cloud: false },
      { id: 'gemini', name: 'Gemini', model: 'gemini-3.8-flash', cloud: true },
      { id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash', cloud: true },
    ]);
  });

  it('an empty fallback key is no key: the link is not built', () => {
    const links = selectLlm(parseEnv({ GEMINI_API_KEY: '  ', DEEPSEEK_API_KEY: '' })).status().links;
    expect(links.map((l) => l.id)).toEqual(['local']);
  });

  it('a local failure goes to the Gemini endpoint with its key and its reasoning switch', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('http://ollama.invalid')) throw new TypeError('fetch failed');
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Гемініта"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof fetch;
    const llm = selectLlm(
      parseEnv({ OLLAMA_URL: 'http://ollama.invalid', GEMINI_API_KEY: 'g-key', LLM_TEMPERATURE: '0.5', LLM_MAX_TOKENS: '300' }),
    );

    let text = '';
    for await (const event of llm.events([{ role: 'user', content: 'привіт' }])) text += event.text;

    expect(text).toBe('Гемініта');
    expect(calls.map((c) => c.url)).toEqual([
      'http://ollama.invalid/api/chat',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ]);
    expect(new Headers(calls[1]!.init?.headers).get('authorization')).toBe('Bearer g-key');
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({
      model: 'gemini-3.8-flash',
      reasoning_effort: 'minimal',
      temperature: 0.5,
      max_tokens: 300,
      stream: true,
    });
    expect(llm.status().lastAnsweredBy).toBe('gemini');
  });

  it('a local failure goes to the DeepSeek endpoint with reasoning_effort none', async () => {
    const calls: string[] = [];
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('http://ollama.invalid')) throw new TypeError('fetch failed');
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return chatSse();
    }) as unknown as typeof fetch;
    const llm = selectLlm(parseEnv({ OLLAMA_URL: 'http://ollama.invalid', DEEPSEEK_API_KEY: 'd-key' }));

    expect(await complete(llm, [{ role: 'user', content: 'привіт' }])).toMatchObject({ content: 'Привіт' });
    expect(calls).toEqual(['http://ollama.invalid/api/chat', 'https://api.deepseek.com/chat/completions']);
    expect(body).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'none' });
  });
});
