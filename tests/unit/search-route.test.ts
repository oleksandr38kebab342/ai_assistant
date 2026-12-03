import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerSearchRoutes } from '../../src/rag/controller.js';
import type { AuthDeps } from '../../src/auth/routes.js';
import type { Retriever } from '../../src/rag/retrieval.js';

describe('registerSearchRoutes', () => {
  it('registers no search route when the caller gives no access rule, so the endpoint answers 404', async () => {
    const app = Fastify({ logger: false });
    const retriever = {
      retrieve: async () => {
        throw new Error('the retriever must not run without access');
      },
    } as unknown as Retriever;
    registerSearchRoutes(app, retriever, 1000, { max: 5, timeWindow: '1 minute' });
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/ai/search', payload: { query: 'контакти' } });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('lets an owner or admin session search, but not a viewer', async () => {
    const roles: Record<string, string> = { s1: 'owner', s2: 'admin', s3: 'viewer' };
    const auth = {
      sessions: { get: (id: string | undefined) => (id && roles[id] ? { userId: id } : undefined) },
      store: { getById: (id: string) => ({ id, email: 'x@example.com', name: 'x', role: roles[id] }) },
    } as unknown as AuthDeps;
    const retriever = { retrieve: async () => ({ chunks: [], embeddingMs: 0, searchMs: 0 }) } as unknown as Retriever;
    const app = Fastify({ logger: false });
    registerSearchRoutes(app, retriever, 1000, { max: 50, timeWindow: '1 minute' }, {
      policy: { auth, token: undefined, allowToken: false, allowedOrigins: [] },
    });
    await app.ready();
    const status = async (session: string) =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/ai/search',
          headers: { cookie: `assistant_session=${session}` },
          payload: { query: 'контакти' },
        })
      ).statusCode;
    try {
      expect(await status('s1')).toBe(200);
      expect(await status('s2')).toBe(200);
      // A viewer is signed in but not allowed: 403, not the 401 of a missing sign-in.
      expect(await status('s3')).toBe(403);
      expect(await status('none')).toBe(401);
    } finally {
      await app.close();
    }
  });
});
