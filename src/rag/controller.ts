import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { searchRequestSchema } from '../chat/dto.js';
import { authorize, sendDenied, type AccessPolicy } from '../auth/policy.js';
import { maskPii } from '../security/content.js';
import type { Retriever } from './retrieval.js';

/** Who may call the search. Raw index text is not for visitors: a signed-in admin or the admin token only. */
interface SearchAccess {
  policy: AccessPolicy;
}

const SNIPPET_CHARS = 300;
const SEARCH_DENIED = 'Пошук доступний лише адміністратору.';

/** Masks e-mail and phone numbers, then cuts the text to a short excerpt. */
function excerpt(text: string): string {
  const masked = maskPii(text);
  return masked.length > SNIPPET_CHARS ? `${masked.slice(0, SNIPPET_CHARS)}…` : masked;
}

/**
 * Registers POST /api/ai/search. Without `access` the route is not registered at all (404), so the
 * endpoint cannot be opened by accident: the caller has to say who may use it.
 */
export function registerSearchRoutes(
  app: FastifyInstance,
  retriever: Retriever,
  maxChars: number,
  rateLimit: object,
  access?: SearchAccess,
): void {
  if (!access) return;
  const schema = searchRequestSchema(maxChars);

  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    // Privileged: owner or admin session, or the token. A viewer may read the panel but not the raw index (403).
    const decision = authorize(request, access.policy, 'privileged');
    if (decision.ok) return;
    if (decision.status === 401) return reply.code(401).send({ error: 'unauthorized', message: SEARCH_DENIED });
    return sendDenied(reply, decision);
  };

  app.post('/api/ai/search', { preHandler: guard, config: { rateLimit } }, async (request) => {
    const body = schema.parse(request.body);
    const started = performance.now();
    const { chunks, embeddingMs, searchMs } = await retriever.retrieve([body.query], {
      topK: body.top_k,
      filter: { sourceTypes: body.source_types, language: body.language },
    });
    request.log.info({ event: 'search', results: chunks.length, embedding_ms: Math.round(embeddingMs), search_ms: Math.round(searchMs) });
    return {
      results: chunks.map((c) => ({
        text: excerpt(c.text),
        dense: c.dense === undefined ? null : Number(c.dense.toFixed(4)),
        lexical: c.lexical === undefined ? null : Number(c.lexical.toFixed(4)),
        source: c.source,
        title: c.title,
        source_type: c.sourceType,
        document_id: c.documentId,
        chunk_index: c.chunkIndex,
      })),
      took_ms: Math.round(performance.now() - started),
    };
  });
}
