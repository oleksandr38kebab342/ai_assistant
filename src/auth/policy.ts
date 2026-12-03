import type { FastifyReply, FastifyRequest } from 'fastify';
import { safeEqual } from '../security/safe-equal.js';
import type { AuthDeps } from './routes.js';
import { readCookie, SESSION_COOKIE } from './session.js';
import type { User } from './store.js';

/** The one header the break-glass token travels in. */
const ADMIN_TOKEN_HEADER = 'x-admin-token';

/** Everything the access rule needs; built once in app.ts and handed to every surface. */
export interface AccessPolicy {
  /** Password sessions; absent when password login is not configured. */
  auth?: AuthDeps;
  /** ADMIN_TOKEN. */
  token: string | undefined;
  /** ALLOW_ADMIN_TOKEN: when off the header is ignored entirely. */
  allowToken: boolean;
  /** ADMIN_ALLOWED_ORIGINS: extra exact origins, for a proxy that rewrites the Host header. */
  allowedOrigins: readonly string[];
}

/**
 * 'read': any signed-in role, viewers included. 'privileged': owner or admin, no Origin check
 * (search, the setup job poll). 'write': owner or admin, and the Origin check.
 */
type Access = 'read' | 'privileged' | 'write';

type Denial = { ok: false; status: 401 | 403 | 503; error: string; message: string };
export type Decision = { ok: true; via: 'session' | 'token'; user?: User } | Denial;

/** The only parser of x-admin-token. A repeated header (an array, or Node's comma-joined value) never equals the token. */
function presentedToken(request: FastifyRequest): string {
  const header = request.headers[ADMIN_TOKEN_HEADER];
  return typeof header === 'string' ? header : '';
}

/** The signed-in user of the request's session cookie, if the session and the user are still good. */
export function sessionUser(request: FastifyRequest, auth?: AuthDeps): User | undefined {
  if (!auth) return undefined;
  const session = auth.sessions.get(readCookie(request, auth.cookieName ?? SESSION_COOKIE));
  return session ? auth.store.getById(session.userId) : undefined;
}

/**
 * True when the Origin header names this server (the Host the request arrived on) or one of the
 * allowed origins. 'null' and any other value are refused. A missing Origin is false here; callers
 * decide what a missing Origin means.
 */
export function originAllowed(request: FastifyRequest, allowed: readonly string[]): boolean {
  const origin = request.headers.origin;
  if (typeof origin !== 'string') return false;
  // The Host the connection arrived with, never request.host: with TRUST_PROXY Fastify reads that from
  // X-Forwarded-Host, which a caller can set to match its own Origin. A proxy that rewrites Host is
  // covered by ADMIN_ALLOWED_ORIGINS instead.
  const host = request.raw.headers.host;
  if (typeof host === 'string' && host !== '' && (origin === `http://${host}` || origin === `https://${host}`)) return true;
  return allowed.includes(origin);
}

const denied = (status: Denial['status'], error: string, message: string): Denial => ({ ok: false, status, error, message });

/**
 * THE access rule. Every admin, search and setup route asks this and nothing else.
 *
 * 1. A write whose Origin is present and not ours (or allowed) is refused, whoever is asking:
 *    a foreign page has no business writing, even with a valid token.
 * 2. A password session of an owner or admin is accepted. A write also needs an Origin header:
 *    a cookie is sent ambiently, so a cookie-authenticated change must prove it came from our page.
 *    A viewer is accepted for reads only; for anything else it is remembered and the token is tried.
 * 3. The break-glass token, when ALLOW_ADMIN_TOKEN is on and one is configured. A custom header is
 *    not ambient, so no Origin is required.
 * 4. Nothing configured at all: 503.
 * 5. A viewer who got this far: 403. 6. Anyone else: 401.
 */
export function authorize(request: FastifyRequest, policy: AccessPolicy, access: Access): Decision {
  const origin = request.headers.origin;
  if (access === 'write' && origin !== undefined && !originAllowed(request, policy.allowedOrigins)) {
    return denied(403, 'bad_origin', 'Запит з чужої адреси заборонено.');
  }

  let viewer = false;
  const user = sessionUser(request, policy.auth);
  if (user) {
    if (user.role === 'owner' || user.role === 'admin') {
      if (access === 'write' && origin === undefined) {
        return denied(403, 'bad_origin', 'Запит з чужої адреси заборонено.');
      }
      return { ok: true, via: 'session', user };
    }
    if (access === 'read') return { ok: true, via: 'session', user };
    viewer = true;
  }

  if (policy.allowToken && policy.token) {
    const presented = presentedToken(request);
    if (presented !== '' && safeEqual(presented, policy.token)) return { ok: true, via: 'token' };
  }

  if (!policy.auth && !(policy.allowToken && policy.token)) {
    return denied(503, 'admin_disabled', 'Адмін-панель вимкнена: не налаштовано вхід.');
  }
  if (viewer) return denied(403, 'forbidden', 'Недостатньо прав.');
  return denied(401, 'unauthorized', 'Увійдіть в адмін-панель.');
}

/** Sends a refused decision as the API's error body. */
export function sendDenied(reply: FastifyReply, denial: Denial): FastifyReply {
  return reply.code(denial.status).send({ error: denial.error, message: denial.message });
}
