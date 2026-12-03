import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface Session {
  token: string;
  userId: string;
  expiresAt: number;
}

/** In-memory sessions: a restart logs everyone out, which is acceptable for a single-server admin. */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly ttlMs: number;

  constructor(ttlHours = 12) {
    this.ttlMs = ttlHours * 60 * 60_000;
  }

  create(userId: string): Session {
    const now = Date.now();
    for (const [token, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(token);
    const session: Session = {
      token: randomBytes(32).toString('base64url'),
      userId,
      expiresAt: now + this.ttlMs,
    };
    this.sessions.set(session.token, session);
    return session;
  }

  get(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return undefined;
    }
    return session;
  }

  destroy(token: string | undefined): void {
    if (token) this.sessions.delete(token);
  }

  /**
   * Ends this user's other sessions after a password change, so a stolen cookie stops working.
   * `keepToken` is the session that made the change: ending it too would log the admin out of
   * the panel they are standing in. Returns how many were removed.
   */
  destroyUser(userId: string, keepToken?: string): number {
    let removed = 0;
    for (const [token, session] of this.sessions) {
      if (session.userId !== userId || token === keepToken) continue;
      this.sessions.delete(token);
      removed++;
    }
    return removed;
  }
}

export function readCookie(request: { headers: Record<string, string | string[] | undefined> }, name: string): string | undefined {
  const raw = request.headers.cookie;
  if (typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    // A malformed %-escape is a broken cookie, which means no session, not a server error.
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The session cookie name. Each installation has its own, so a cookie set by one instance on the same
 * host is not accepted by another. Without an instance id the historical name is kept.
 */
export function sessionCookieName(instanceId?: string): string {
  return instanceId ? `${SESSION_COOKIE}_${instanceId}` : SESSION_COOKIE;
}

/** Base name of the admin session cookie (neutral, so it does not carry a brand). */
export const SESSION_COOKIE = 'assistant_session';

/** COOKIE_SECURE: a fixed Secure flag, or 'auto' = set it when the request came over HTTPS. */
export type CookieSecure = boolean | 'auto';

export function sessionCookie(
  token: string,
  ttlHours: number,
  secure: boolean,
  name = SESSION_COOKIE,
  path = '/',
): string {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    `Path=${path}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${ttlHours * 3600}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(name = SESSION_COOKIE, path = '/'): string {
  return `${name}=; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** Where the session cookie lives and how long it lasts; the same values for set and clear. */
export interface SessionCookieOptions {
  name: string;
  path: string;
  ttlHours: number;
  secure: CookieSecure;
}

/** Opens a session for a user who has just proved the password and sets its cookie on the reply. */
export function startSession(reply: FastifyReply, sessions: SessionStore, userId: string, opts: SessionCookieOptions): void {
  const session = sessions.create(userId);
  // request.protocol honours X-Forwarded-Proto only behind a trusted proxy (TRUST_PROXY).
  const secure = opts.secure === 'auto' ? reply.request.protocol === 'https' : opts.secure;
  reply.header('set-cookie', sessionCookie(session.token, opts.ttlHours, secure, opts.name, opts.path));
}

/** Ends the session the request carries and clears its cookie. */
export function endSession(request: FastifyRequest, reply: FastifyReply, sessions: SessionStore, opts: SessionCookieOptions): void {
  sessions.destroy(readCookie(request, opts.name));
  reply.header('set-cookie', clearSessionCookie(opts.name, opts.path));
}
