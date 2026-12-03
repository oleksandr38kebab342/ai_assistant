import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthStore } from '../../src/auth/store.js';

const root = resolve(import.meta.dirname, '..', '..');
const script = join(root, 'scripts', 'create-admin.ts');
const PASSWORD = 'correct horse battery';
const EMAIL = 'owner@example.com';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'create-admin-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scripts/create-admin.ts (item 8)', () => {
  it('writes the owner to AUTH_DIR, the same users file the server reads', () => {
    const authDir = join(dir, 'auth');
    const decoy = join(dir, 'decoy', 'users.json');
    const res = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 90_000,
      env: {
        ...process.env,
        AUTH_DIR: authDir,
        AUTH_USERS_FILE: decoy,
        ADMIN_EMAIL: EMAIL,
        ADMIN_PASSWORD: PASSWORD,
      },
    });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`owner created: ${EMAIL}`);

    const store = new AuthStore(join(authDir, 'users.json'), join(authDir, 'audit.log'));
    expect(store.verify(EMAIL, PASSWORD)?.role).toBe('owner');
    expect(existsSync(decoy)).toBe(false);
  }, 120_000);

  it('refuses to run without ADMIN_PASSWORD', () => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, AUTH_DIR: join(dir, 'auth'), ADMIN_PASSWORD: '' },
    });
    expect(res.status).toBe(1);
    expect(existsSync(join(dir, 'auth', 'users.json'))).toBe(false);
  }, 120_000);

  it('refuses a password shorter than the minimum, names the rule and creates nothing', () => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, AUTH_DIR: join(dir, 'auth'), ADMIN_EMAIL: EMAIL, ADMIN_PASSWORD: 'short' },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Пароль має бути від 10 символів.');
    expect(existsSync(join(dir, 'auth', 'users.json'))).toBe(false);
  }, 120_000);
});
