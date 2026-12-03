import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerAuthRoutes } from '../../src/auth/routes.js';
import { SessionStore } from '../../src/auth/session.js';
import { AuthStore } from '../../src/auth/store.js';

let dir: string;
let store: AuthStore;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'auth-'));
  store = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
  store.bootstrap({ email: 'Admin@Example.com', password: 'correct horse battery' });
  app = Fastify({ logger: false });
  registerAuthRoutes(app, { store, sessions: new SessionStore(12), ttlHours: 12, secureCookie: false });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const login = (email: string, password: string) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });

describe('AuthStore', () => {
  it('verifies a password case-insensitively on email', () => {
    expect(store.verify('admin@example.com', 'correct horse battery')?.role).toBe('owner');
    expect(store.verify('admin@example.com', 'wrong')).toBeUndefined();
  });

  it('does not create a second owner on restart', () => {
    const again = new AuthStore(join(dir, 'users.json'), join(dir, 'audit.log'));
    expect(again.bootstrap({ email: 'other@example.com' }).created).toBe(false);
  });

  it('generates a password once when none is supplied', () => {
    const fresh = new AuthStore(join(dir, 'fresh', 'users.json'));
    const first = fresh.bootstrap({ email: 'owner@example.com' });
    expect(first.created).toBe(true);
    expect(first.generatedPassword).toBeTruthy();
    expect(fresh.verify('owner@example.com', first.generatedPassword!)).toBeTruthy();
    expect(fresh.bootstrap({ email: 'other@example.com' }).created).toBe(false);
  });
});

describe('auth routes', () => {
  it('rejects a wrong password without a cookie', async () => {
    const res = await login('admin@example.com', 'wrong');
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('logs in, identifies the session, and logs out', async () => {
    const res = await login('admin@example.com', 'correct horse battery');
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe('admin@example.com');
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    expect(cookie).toContain('assistant_session=');

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.role).toBe('owner');

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: 'http://localhost:80' } });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');

    const after = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('does not accept a session from another user id', async () => {
    const res = await login('admin@example.com', 'correct horse battery');
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const other = new SessionStore(12);
    const fake = other.create('usr-does-not-exist');
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `assistant_session=${fake.token}` } });
    expect(me.statusCode).toBe(401);
    expect(cookie).toBeTruthy();
  });
});
