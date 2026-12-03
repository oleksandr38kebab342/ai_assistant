import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toApiError } from '../http/errors.js';
import { DEFAULT_LANGUAGE, getLocale } from '../locale/index.js';
import { chatRequestSchema } from './dto.js';
import type { ChatService, ChatTimings } from './service.js';

interface ChatRoutesOptions {
  maxChars: number;
  rateLimit: object;
  model: string;
  logQueries: boolean;
  /** Generations one client address may run at once; the rest are refused instead of queued. */
  maxInFlightPerClient: number;
  /** Site language (e.g. "en"); the visitor-facing error texts are taken from its bundle. Default: DEFAULT_LANGUAGE. */
  locale?: string;
}

/** The 429 body for a client that already has a generation running, in the site language. */
function clientBusy(locale: string | undefined) {
  return { error: 'client_busy', message: getLocale(locale ?? DEFAULT_LANGUAGE).errors.client_busy };
}

function logTurn(
  log: FastifyBaseLogger,
  options: ChatRoutesOptions,
  conversationId: string,
  message: string,
  timings: ChatTimings,
  streamed: boolean,
): void {
  log.info({
    event: 'chat',
    streamed,
    conversation_id: conversationId,
    query: options.logQueries ? message.slice(0, 200) : undefined,
    query_chars: message.length,
    retrieval_ms: Math.round(timings.retrievalMs),
    llm_ms: Math.round(timings.llmMs),
    total_ms: Math.round(timings.totalMs),
    rewrite_ms: Math.round(timings.rewriteMs),
    chunks: timings.chunks,
    context_tokens: timings.contextTokens,
    prompt_tokens: timings.promptTokens,
    completion_tokens: timings.completionTokens,
    model: options.model,
  });
}

export function registerChatRoutes(app: FastifyInstance, chat: ChatService, options: ChatRoutesOptions): void {
  const schema = chatRequestSchema(options.maxChars);

  // Fairness, not throttling: one address may hold a single generation at a time, so the shared
  // queue is never occupied by one visitor while everybody else waits behind them.
  const inFlight = new Map<string, number>();
  const acquireClient = (ip: string): (() => void) | undefined => {
    const current = inFlight.get(ip) ?? 0;
    if (current >= options.maxInFlightPerClient) return undefined;
    inFlight.set(ip, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(ip) ?? 1) - 1;
      if (left <= 0) inFlight.delete(ip);
      else inFlight.set(ip, left);
    };
  };

  /**
   * What both chat routes do before a generation starts: parse the body, take the client's slot, and
   * stop the generation when the client goes away. A busy client gets the 429 here and no result.
   */
  const admit = (request: FastifyRequest, reply: FastifyReply) => {
    const body = schema.parse(request.body);
    const release = acquireClient(request.ip);
    if (!release) {
      reply.code(429).header('retry-after', '5').send(clientBusy(options.locale));
      return undefined;
    }
    const abort = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) abort.abort();
    });
    return { body, release, signal: abort.signal };
  };

  app.post('/api/ai/chat', { config: { rateLimit: options.rateLimit } }, async (request, reply) => {
    const admitted = admit(request, reply);
    if (!admitted) return reply;
    try {
      const { response, timings } = await chat.answer(admitted.body.message, admitted.body.conversation_id, admitted.signal);
      logTurn(request.log, options, response.conversation_id, admitted.body.message, timings, false);
      return response;
    } finally {
      admitted.release();
    }
  });

  /** Server-Sent Events: "start", many "token", then "done" (or "error"). */
  app.post('/api/ai/chat/stream', { config: { rateLimit: options.rateLimit } }, async (request, reply) => {
    const admitted = admit(request, reply);
    if (!admitted) return reply;
    const { body, release, signal } = admitted;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    try {
      for await (const event of chat.stream(body.message, body.conversation_id, signal)) {
        if (event.type === 'start') send('start', { conversation_id: event.conversationId });
        else if (event.type === 'token') send('token', { text: event.text });
        else {
          send('done', event.response);
          logTurn(request.log, options, event.response.conversation_id, body.message, event.timings, true);
        }
      }
    } catch (e) {
      if (!signal.aborted) {
        const { body: errorBody } = toApiError(e, options.locale);
        if (errorBody.error === 'llm_busy') request.log.warn({ event: 'load_shed', error: errorBody.error });
        else request.log.error({ err: e, event: 'chat_error' });
        send('error', errorBody);
      }
    } finally {
      clearInterval(heartbeat);
      release();
      res.end();
    }
  });
}
