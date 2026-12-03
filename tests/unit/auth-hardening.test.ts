import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerAuthRoutes } from '../../src/auth/routes.js';
import { readCookie, SessionStore } from '../../src/auth/session.js';
import { AuthStore } from '../../src/auth/store.js';

const PASSWORD = 'correct horse battery';
const NEXT_PASSWORD = 'new horse battery staple';
const EMAIL = 'owner@example.com';

let dir: string;
let app: FastifyInstance | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'auth-hard-'));
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function makeApp(sessions = new SessionStore(12)) {
  const store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
  store.bootstrap({ email: EMAIL, password: PASSWORD });
  app = Fastify({ logger: false });
  registerAuthRoutes(app, { store, sessions, ttlHours: 12, secureCookie: false });
  await app.ready();
  return { store, sessions, app };
}

const login = (password: string) =>
  app!.inject({ method: 'POST', url: '/api/auth/login', payload: { email: EMAIL, password } });

const cookieFrom = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

describe('users file integrity (item 1)', () => {
  it('refuses to start on a corrupt users.json and leaves the file byte-for-byte intact', () => {
    const file = join(dir, 'users.json');
    const garbage = '{"users": [{"id": "usr-1", "email": ';
    writeFileSync(file, garbage, 'utf8');
    expect(() => new AuthStore(file, join(dir, 'audit.log'))).toThrow(/users\.json/);
    expect(readFileSync(file, 'utf8')).toBe(garbage);
  });

  it('refuses an empty users.json instead of treating it as "no users"', () => {
    const file = join(dir, 'users.json');
    writeFileSync(file, '', 'utf8');
    expect(() => new AuthStore(file, join(dir, 'audit.log'))).toThrow(/users\.json/);
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('refuses a parseable file that has no users array', () => {
    const file = join(dir, 'users.json');
    writeFileSync(file, '{"owner": true}', 'utf8');
    expect(() => new AuthStore(file, join(dir, 'audit.log'))).toThrow(/users\.json/);
    expect(readFileSync(file, 'utf8')).toBe('{"owner": true}');
  });

  it('treats a missing users.json as a first start and bootstraps the owner', () => {
    const store = new AuthStore(join(dir, 'fresh', 'users.json'), join(dir, 'audit.log'));
    expect(store.bootstrap({ email: EMAIL, password: PASSWORD }).created).toBe(true);
    expect(store.verify(EMAIL, PASSWORD)?.role).toBe('owner');
  });
});

describe('malformed session cookie (item 2)', () => {
  it('readCookie returns undefined for an invalid percent-encoding', () => {
    expect(readCookie({ headers: { cookie: 'assistant_session=%' } }, 'assistant_session')).toBeUndefined();
    expect(readCookie({ headers: { cookie: 'assistant_session=%E0%A4%A' } }, 'assistant_session')).toBeUndefined();
  });

  it('readCookie still decodes a well-formed value', () => {
    expect(readCookie({ headers: { cookie: 'assistant_session=a%2Bb' } }, 'assistant_session')).toBe('a+b');
  });

  it('answers 401, not 500, for a broken assistant_session cookie on /me and change-password', async () => {
    await makeApp();
    const me = await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: 'assistant_session=%' } });
    expect(me.statusCode).toBe(401);
    const change = await app!.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: 'assistant_session=%', origin: 'http://localhost:80' },
      payload: { current: PASSWORD, next: NEXT_PASSWORD },
    });
    expect(change.statusCode).toBe(401);
  });
});

describe('password change revokes sessions (item 3)', () => {
  it('SessionStore.destroyUser removes only that user sessions', () => {
    const sessions = new SessionStore(12);
    const a1 = sessions.create('usr-a');
    const a2 = sessions.create('usr-a');
    const b = sessions.create('usr-b');
    expect(sessions.destroyUser('usr-a')).toBe(2);
    expect(sessions.get(a1.token)).toBeUndefined();
    expect(sessions.get(a2.token)).toBeUndefined();
    expect(sessions.get(b.token)).toBeDefined();
  });

  it('destroyUser keeps the session named by keepToken', () => {
    const sessions = new SessionStore(12);
    const keep = sessions.create('usr-a');
    const other = sessions.create('usr-a');
    expect(sessions.destroyUser('usr-a', keep.token)).toBe(1);
    expect(sessions.get(keep.token)).toBeDefined();
    expect(sessions.get(other.token)).toBeUndefined();
  });

  it('changing the password ends the other sessions but keeps the one that changed it', async () => {
    await makeApp();
    const oldCookie = cookieFrom(await login(PASSWORD));
    const otherCookie = cookieFrom(await login(PASSWORD));
    expect((await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } })).statusCode).toBe(200);

    const change = await app!.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: oldCookie, origin: 'http://localhost:80', 'content-type': 'application/json' },
      payload: { current: PASSWORD, next: NEXT_PASSWORD },
    });
    expect(change.statusCode).toBe(200);

    // The admin stays signed in where they are standing; every other cookie for them is dead,
    // which is the point of revoking: a stolen session must not survive a password change.
    expect((await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } })).statusCode).toBe(200);
    expect((await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } })).statusCode).toBe(401);
    expect((await login(PASSWORD)).statusCode).toBe(401);
    expect((await login(NEXT_PASSWORD)).statusCode).toBe(200);
  });

  it('a failed password change keeps the sessions alive', async () => {
    await makeApp();
    const cookie = cookieFrom(await login(PASSWORD));
    const bad = await app!.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie, origin: 'http://localhost:80', 'content-type': 'application/json' },
      payload: { current: 'wrong password', next: NEXT_PASSWORD },
    });
    expect(bad.statusCode).toBe(400);
    expect((await app!.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode).toBe(200);
  });
});
