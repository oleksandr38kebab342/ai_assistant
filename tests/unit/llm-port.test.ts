import { afterEach, describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { toApiError } from '../../src/http/errors.js';
import { LlmError } from '../../src/llm/errors.js';
import { selectLlm, type SelectLlmEnv } from '../../src/llm/select.js';
import type { ChatMessage, LlmClient, LlmStreamEvent } from '../../src/llm/types.js';
import { getLocale } from '../../src/locale/index.js';

const uk = getLocale('uk').errors;
const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'питання' }];

/** No queue room and no queue deadline, so a test controls every generation itself. */
const UNQUEUED = { LLM_MAX_CONCURRENT: 1, LLM_MAX_QUEUED: 0, LLM_QUEUE_TIMEOUT_MS: 0 };

const OPENAI_ENV: SelectLlmEnv = {
  ...parseEnv({ LLM_PROVIDER: 'openai', LLM_BASE_URL: 'http://llm.invalid', OLLAMA_URL: 'http://x.invalid', LLM_MODEL: 'm' }),
  ...UNQUEUED,
};

const OLLAMA_ENV: SelectLlmEnv = {
  ...parseEnv({ OLLAMA_URL: 'http://ollama.invalid', LLM_MODEL: 'm' }),
  ...UNQUEUED,
};

const OPENAI_TOKEN = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const OPENAI_DONE = 'data: [DONE]\n\n';
const OLLAMA_TOKEN = '{"message":{"content":"ok"}}\n';
const OLLAMA_DONE = '{"done":true,"message":{"content":""},"prompt_eval_count":1,"eval_count":1}\n';

/** What differs between the two provider clients; every test below runs once per mode. */
interface Mode {
  name: string;
  make: (over?: Partial<SelectLlmEnv>) => LlmClient;
  chatUrl: string;
  healthUrl: string;
  healthBody: unknown;
  token: string;
  done: string;
  /** One stream line that reports an error, as this provider writes it. */
  streamError: string;
}

const MODES: Mode[] = [
  {
    name: 'openai',
    make: (over = {}) => selectLlm({ ...OPENAI_ENV, ...over }),
    chatUrl: 'http://llm.invalid/v1/chat/completions',
    healthUrl: 'http://llm.invalid/v1/models',
    healthBody: { data: [{ id: 'm' }] },
    token: OPENAI_TOKEN,
    done: OPENAI_DONE,
    streamError: 'data: {"error":{"message":"boom"}}\n\n',
  },
  {
    name: 'ollama',
    make: (over = {}) => selectLlm({ ...OLLAMA_ENV, ...over }),
    chatUrl: 'http://ollama.invalid/api/chat',
    healthUrl: 'http://ollama.invalid/api/tags',
    healthBody: { models: [{ name: 'm:latest' }] },
    token: OLLAMA_TOKEN,
    done: OLLAMA_DONE,
    streamError: '{"error":"boom"}\n',
  },
];

const encode = (s: string) => new TextEncoder().encode(s);

/** A streamed 200 response: each part is one network chunk. The body stays open when `open` is set. */
function streamResponse(parts: (string | Uint8Array)[], open = false): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(typeof part === 'string' ? encode(part) : part);
        if (!open) controller.close();
      },
    }),
    { status: 200 },
  );
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const realFetch = globalThis.fetch;

/** Replaces fetch for the test; the original is restored in afterEach. */
function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    impl(String(input), init)) as unknown as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Reads a whole answer the way ChatService does: the text of every event, in order. */
async function collect(llm: LlmClient, signal?: AbortSignal): Promise<{ text: string; last?: LlmStreamEvent }> {
  let text = '';
  let last: LlmStreamEvent | undefined;
  for await (const event of llm.events(MESSAGES, signal)) {
    text += event.text;
    last = event;
  }
  return { text, last };
}

/** Runs a generation that must fail, and checks that the failure gave its queue slot back. */
async function failure(llm: LlmClient, signal?: AbortSignal): Promise<LlmError> {
  const error: unknown = await collect(llm, signal).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(LlmError);
  expect(llm.load).toEqual({ active: 0, waiting: 0 });
  return error as LlmError;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('LLM port: queue in openai mode', () => {
  it('holds one slot while a generation streams and turns a second one away at once', async () => {
    stubFetch(async () => streamResponse([OPENAI_TOKEN], true));
    const llm = selectLlm({ ...OPENAI_ENV });

    const first = llm.events(MESSAGES);
    expect((await first.next()).value).toEqual({ text: 'ok', done: false });
    expect(llm.load).toEqual({ active: 1, waiting: 0 });

    const second = llm.events(MESSAGES);
    const error: unknown = await second.next().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'busy' });
    expect(llm.load).toEqual({ active: 1, waiting: 0 });

    await first.return(undefined as never);
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });

  it('queues a second generation within LLM_MAX_QUEUED and admits it when the first ends', async () => {
    let calls = 0;
    stubFetch(async () => {
      calls++;
      return streamResponse([OPENAI_TOKEN], true);
    });
    const llm = selectLlm({ ...OPENAI_ENV, LLM_MAX_QUEUED: 1 });

    const first = llm.events(MESSAGES);
    await first.next();
    const second = llm.events(MESSAGES);
    const pending = second.next();
    await tick();
    expect(llm.load).toEqual({ active: 1, waiting: 1 });
    expect(calls).toBe(1);

    await first.return(undefined as never);
    expect(await pending).toEqual({ value: { text: 'ok', done: false }, done: false });
    expect(calls).toBe(2);
    expect(llm.load).toEqual({ active: 1, waiting: 0 });

    await second.return(undefined as never);
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });

  it('turns a queued caller away with busy when LLM_QUEUE_TIMEOUT_MS passes, without calling the provider', async () => {
    let calls = 0;
    stubFetch(async () => {
      calls++;
      return streamResponse([OPENAI_TOKEN], true);
    });
    const llm = selectLlm({ ...OPENAI_ENV, LLM_MAX_QUEUED: 1, LLM_QUEUE_TIMEOUT_MS: 20 });

    const first = llm.events(MESSAGES);
    await first.next();
    const second = llm.events(MESSAGES);
    const error: unknown = await second.next().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'busy' });
    expect(calls).toBe(1);
    // The timed-out caller leaves the queue, so it no longer counts as waiting.
    expect(llm.load).toEqual({ active: 1, waiting: 0 });

    await first.return(undefined as never);
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });
});

describe('LLM port: reasoning blocks are stripped', () => {
  it('openai: strips a <think> block whose tags are split across SSE chunks', async () => {
    stubFetch(async () =>
      streamResponse([
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>secret</th"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ink>Answer"}}]}\n\n',
        OPENAI_DONE,
      ]),
    );

    const { text } = await collect(selectLlm({ ...OPENAI_ENV }));
    expect(text).toBe('Answer');
    expect(text).not.toMatch(/think|secret/);
  });

  it('ollama: strips a <think> block that sits on one NDJSON line', async () => {
    stubFetch(async () =>
      streamResponse([
        '{"message":{"content":"<think>x</think>Hi"}}\n',
        '{"done":true,"message":{"content":""},"prompt_eval_count":3,"eval_count":2}\n',
      ]),
    );

    const { text, last } = await collect(selectLlm({ ...OLLAMA_ENV }));
    expect(text).toBe('Hi');
    expect(last).toEqual({ text: '', done: true, promptTokens: 3, completionTokens: 2 });
  });

  it('ollama: strips a <think> block whose tags are split across NDJSON lines', async () => {
    stubFetch(async () =>
      streamResponse([
        '{"message":{"content":"<thi"}}\n',
        '{"message":{"content":"nk>x</th"}}\n',
        '{"message":{"content":"ink>Hi"}}\n',
        OLLAMA_DONE,
      ]),
    );

    const { text } = await collect(selectLlm({ ...OLLAMA_ENV }));
    expect(text).toBe('Hi');
  });

  it('openai: an SSE line cut inside a UTF-8 character is reassembled', async () => {
    const bytes = encode('data: {"choices":[{"delta":{"content":"Гаразд"}}]}\n\ndata: [DONE]\n\n');
    // 0xd0 is the lead byte of "Г"; the first network chunk ends right after it.
    const cut = bytes.indexOf(0xd0) + 1;
    stubFetch(async () => streamResponse([bytes.slice(0, cut), bytes.slice(cut)]));

    const { text } = await collect(selectLlm({ ...OPENAI_ENV }));
    expect(text).toBe('Гаразд');
  });
});

describe.each(MODES)('LLM port: error mapping in $name mode', (mode) => {
  it('HTTP 500 becomes unavailable with its status, and a 503 for the visitor', async () => {
    stubFetch(async () => new Response('backend detail', { status: 500 }));

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'unavailable', status: 500 });
    expect(toApiError(error)).toEqual({ status: 503, body: { error: 'llm_unavailable', message: uk.llm_unavailable } });
  });

  it('HTTP 404 becomes unavailable and a 503 for the visitor', async () => {
    stubFetch(async () => new Response('not found', { status: 404 }));

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'unavailable', status: 404 });
    expect(toApiError(error)).toEqual({ status: 503, body: { error: 'llm_unavailable', message: uk.llm_unavailable } });
  });

  it('a TimeoutError from fetch becomes timeout, and a 504 for the visitor', async () => {
    stubFetch(async () => {
      throw new DOMException('t', 'TimeoutError');
    });

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'timeout' });
    expect(toApiError(error)).toEqual({ status: 504, body: { error: 'llm_timeout', message: uk.llm_timeout } });
  });

  it('a network failure (TypeError fetch failed) becomes unavailable, and a 503 for the visitor', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'unavailable' });
    expect(error.status).toBeUndefined();
    expect(error.message).toContain('fetch failed');
    expect(toApiError(error)).toEqual({ status: 503, body: { error: 'llm_unavailable', message: uk.llm_unavailable } });
  });

  it('a network failure never shows the backend address or the raw error to the visitor', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const error = await failure(mode.make());
    expect(JSON.stringify(toApiError(error).body)).not.toMatch(/invalid|fetch failed/);
  });

  it('a backend error body never reaches the visitor message', async () => {
    stubFetch(async () => new Response('secret-detail from backend', { status: 500 }));

    const error = await failure(mode.make());
    expect(JSON.stringify(toApiError(error).body)).not.toMatch(/secret-detail|500/);
  });

  it('an already aborted caller is refused as aborted, and no request is sent', async () => {
    let calls = 0;
    stubFetch(async () => {
      calls++;
      return streamResponse([mode.token, mode.done]);
    });
    const controller = new AbortController();
    controller.abort();

    const error = await failure(mode.make(), controller.signal);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(calls).toBe(0);
    expect(toApiError(error)).toEqual({ status: 499, body: { error: 'client_closed', message: uk.client_closed } });
  });

  it('a caller who aborts while the request is in flight gets aborted, not unavailable', async () => {
    stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const error = await failure(mode.make(), controller.signal);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(toApiError(error)).toEqual({ status: 499, body: { error: 'client_closed', message: uk.client_closed } });
  });

  it('a caller who aborts mid-answer gets aborted, and the slot is freed', async () => {
    stubFetch(async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encode(mode.token));
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('The operation was aborted.', 'AbortError')),
            );
          },
        }),
        { status: 200 },
      ),
    );
    const llm = mode.make();
    const controller = new AbortController();

    const generation = llm.events(MESSAGES, controller.signal);
    expect((await generation.next()).value).toEqual({ text: 'ok', done: false });
    controller.abort();

    const error: unknown = await generation.next().catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });

  it('a stream that stalls past LLM_TIMEOUT_MS becomes timeout, not unavailable', async () => {
    // Like undici, the body errors with the signal's reason, which is a TimeoutError for AbortSignal.timeout.
    stubFetch(async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encode(mode.token));
            init?.signal?.addEventListener('abort', () => controller.error(init?.signal?.reason));
          },
        }),
        { status: 200 },
      ),
    );

    const error = await failure(mode.make({ LLM_TIMEOUT_MS: 50 }));
    expect(error).toMatchObject({ kind: 'timeout' });
    expect(toApiError(error)).toEqual({ status: 504, body: { error: 'llm_timeout', message: uk.llm_timeout } });
  });

  // Found by this suite: openai mode used to turn a 200 proxy page into an empty successful answer.
  it('an HTTP 200 body that is not a stream (a proxy page) is an error, not an empty answer', async () => {
    stubFetch(async () => streamResponse(['<html><body>proxy login page</body></html>\n']));

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'unavailable' });
  });

  it('an error inside the stream becomes unavailable with the provider message', async () => {
    stubFetch(async () => streamResponse([mode.streamError]));

    const error = await failure(mode.make());
    expect(error).toMatchObject({ kind: 'unavailable' });
    expect(error.message).toBe('boom');
    expect(toApiError(error)).toEqual({ status: 503, body: { error: 'llm_unavailable', message: uk.llm_unavailable } });
  });
});

describe.each(MODES)('LLM port: factory and boundaries in $name mode', (mode) => {
  it('starts idle, and reports health from its own provider endpoint', async () => {
    const urls: string[] = [];
    stubFetch(async (url) => {
      urls.push(url);
      return jsonResponse(mode.healthBody);
    });
    const llm = mode.make();

    expect(llm.load).toEqual({ active: 0, waiting: 0 });
    expect(await llm.health()).toMatchObject({ ok: true, modelAvailable: true });
    expect(urls).toEqual([mode.healthUrl]);
  });

  it('sends the visitor text as JSON data, so quotes and fake fields cannot change the request', async () => {
    let body = '';
    stubFetch(async (_url, init) => {
      body = String(init?.body);
      return streamResponse([mode.done]);
    });
    const hostile = '", "model": "evil", "stream": false} data: {"choices":[]}\n\n';

    const llm = mode.make();
    for await (const _event of llm.events([{ role: 'user', content: hostile }])) {
      // drain the stream
    }

    const sent = JSON.parse(body) as { model: string; stream: boolean; messages: ChatMessage[] };
    expect(sent.messages).toEqual([{ role: 'user', content: hostile }]);
    expect(sent.model).toBe('m');
    expect(sent.stream).toBe(true);
  });
});

describe('LLM port: provider selection boundaries', () => {
  it.each([
    { provider: '  ', url: 'http://ollama.invalid/api/chat' },
    { provider: '', url: 'http://ollama.invalid/api/chat' },
    { provider: 'ollama', url: 'http://ollama.invalid/api/chat' },
    { provider: 'openai', url: 'http://llm.invalid/v1/chat/completions' },
  ])('LLM_PROVIDER=$provider picks the endpoint $url', async ({ provider, url }) => {
    const urls: string[] = [];
    stubFetch(async (requested) => {
      urls.push(requested);
      return streamResponse([]);
    });
    const env = parseEnv({ LLM_PROVIDER: provider, LLM_BASE_URL: 'http://llm.invalid', OLLAMA_URL: 'http://ollama.invalid', LLM_MODEL: 'm' });
    const llm = selectLlm(env);

    for await (const _event of llm.events(MESSAGES)) {
      // drain the stream
    }
    expect(urls).toEqual([url]);
  });

  it('LLM_PROVIDER=openai with a blank LLM_BASE_URL is rejected', () => {
    expect(() => selectLlm({ ...OPENAI_ENV, LLM_BASE_URL: '   ' })).toThrow(/LLM_BASE_URL/);
  });
});

describe('LLM port: selectLlm passes the env to the Ollama backend', () => {
  async function sentBody(env: SelectLlmEnv): Promise<Record<string, unknown>> {
    let body = '';
    stubFetch(async (_url, init) => {
      body = String(init?.body);
      return streamResponse([OLLAMA_DONE]);
    });
    for await (const _event of selectLlm(env).events(MESSAGES)) {
      // drain the stream
    }
    return JSON.parse(body) as Record<string, unknown>;
  }

  it('uses the src/config/env.ts defaults when the tuning fields are unset', async () => {
    const sent = await sentBody(parseEnv({ OLLAMA_URL: 'http://ollama.invalid', LLM_MODEL: 'm' }));
    expect(sent).toMatchObject({ model: 'm', keep_alive: '30m', options: { num_ctx: 8192, num_predict: 700, temperature: 0.2 } });
    expect(sent).not.toHaveProperty('think');
    expect(sent.options).not.toHaveProperty('num_gpu');
  });

  it('carries every LLM_* tuning value', async () => {
    const sent = await sentBody({
      ...OLLAMA_ENV,
      LLM_NUM_CTX: 4096,
      LLM_NUM_GPU: 37,
      LLM_MAX_TOKENS: 300,
      LLM_TEMPERATURE: 0.7,
      LLM_THINK: false,
      LLM_KEEP_ALIVE: '5m',
    });
    expect(sent).toMatchObject({
      keep_alive: '5m',
      think: false,
      options: { num_ctx: 4096, num_gpu: 37, num_predict: 300, temperature: 0.7 },
    });
  });

  it('applies the queue limits from the env in ollama mode too', async () => {
    stubFetch(async () => streamResponse([OLLAMA_TOKEN], true));
    const llm = selectLlm({ ...OLLAMA_ENV, LLM_MAX_CONCURRENT: 2, LLM_MAX_QUEUED: 0 });
    const first = llm.events(MESSAGES);
    const second = llm.events(MESSAGES);
    await first.next();
    await second.next();
    expect(llm.load).toEqual({ active: 2, waiting: 0 });
    await expect(llm.events(MESSAGES).next()).rejects.toMatchObject({ kind: 'busy' });
    await first.return(undefined as never);
    await second.return(undefined as never);
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
  });
});
