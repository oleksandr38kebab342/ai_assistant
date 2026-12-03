import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { emailSchema } from './email.js';
import { originAllowed, sessionUser } from './policy.js';
import { endSession, readCookie, SESSION_COOKIE, startSession, type CookieSecure, type SessionCookieOptions, type SessionStore } from './session.js';
import { AuthStore, PASSWORD_MIN, publicUser } from './store.js';

export interface AuthDeps {
  store: AuthStore;
  sessions: SessionStore;
  ttlHours: number;
  secureCookie: CookieSecure;
  /** Session cookie name; defaults to assistant_session. The server passes the per-instance name. */
  cookieName?: string;
  /** Cookie Path; defaults to /. The server passes the base path. */
  cookiePath?: string;
}

interface AuthRouteOptions {
  /** ADMIN_ALLOWED_ORIGINS: extra exact origins that may send session requests. */
  allowedOrigins?: readonly string[];
  /** Shared per-client limit for login and change-password: one bucket, so a guess cannot be split. */
  limit?: preHandlerHookHandler;
}

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(400),
});

const passwordSchema = z.object({
  current: z.string().min(1).max(400),
  next: z.string().min(PASSWORD_MIN).max(400),
});

const cookieOptions = (deps: AuthDeps): SessionCookieOptions => ({
  name: deps.cookieName ?? SESSION_COOKIE,
  path: deps.cookiePath ?? '/',
  ttlHours: deps.ttlHours,
  secure: deps.secureCookie,
});

const BAD_ORIGIN = { error: 'bad_origin', message: 'Запит з чужої адреси заборонено.' };

export function registerAuthRoutes(app: FastifyInstance, deps: AuthDeps, options: AuthRouteOptions = {}): void {
  const allowed = options.allowedOrigins ?? [];
  const preHandler = options.limit ? [options.limit] : [];
  const cookie = cookieOptions(deps);
  const ourOrigin = (request: FastifyRequest): boolean => originAllowed(request, allowed);

  app.post('/api/auth/login', { preHandler }, async (request, reply) => {
    // Login is the one session request a missing Origin is allowed for: no session exists yet.
    if (request.headers.origin !== undefined && !ourOrigin(request)) return reply.code(403).send(BAD_ORIGIN);
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: 'Введіть email і пароль.' });
    const user = deps.store.verify(parsed.data.email, parsed.data.password);
    deps.store.audit({
      event: user ? 'login_ok' : 'login_failed',
      email: parsed.data.email.trim().toLocaleLowerCase(),
      ip: request.ip,
      user_agent: request.headers['user-agent'] ?? '',
    });
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Невірний email або пароль.' });
    startSession(reply, deps.sessions, user.id, cookie);
    return reply.send({ user: publicUser(user) });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    // A session write: a missing Origin is refused too, since the cookie travels without one.
    if (request.headers.origin === undefined || !ourOrigin(request)) return reply.code(403).send(BAD_ORIGIN);
    endSession(request, reply, deps.sessions, cookie);
    return reply.send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const user = sessionUser(request, deps);
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Увійдіть.' });
    return reply.send({ user: publicUser(user) });
  });

  app.post('/api/auth/change-password', { preHandler }, async (request, reply) => {
    if (request.headers.origin === undefined || !ourOrigin(request)) return reply.code(403).send(BAD_ORIGIN);
    const user = sessionUser(request, deps);
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Увійдіть.' });
    const parsed = passwordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', message: `Новий пароль має бути від ${PASSWORD_MIN} символів.` });
    }
    if (!deps.store.verify(user.email, parsed.data.current)) {
      return reply.code(400).send({ error: 'invalid_password', message: 'Поточний пароль невірний.' });
    }
    deps.store.setPassword(user.id, parsed.data.next);
    deps.sessions.destroyUser(user.id, readCookie(request, cookie.name));
    return reply.send({ ok: true });
  });
}
