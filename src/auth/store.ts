import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from '../storage/atomic.js';

type Role = 'owner' | 'admin' | 'viewer';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  created_at: string;
  disabled?: boolean;
}

interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

interface UsersFile {
  users: User[];
}

function isUsersFile(value: unknown): value is UsersFile {
  return typeof value === 'object' && value !== null && Array.isArray((value as { users?: unknown }).users);
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt}$${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [kind, n, r, p, salt, expected] = stored.split('$');
  if (kind !== 'scrypt' || !n || !r || !p || !salt || !expected) return false;
  try {
    const actual = scryptSync(password, salt, expected.length / 2, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return timingSafeEqual(actual, Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

const normalizeEmail = (email: string): string => email.trim().toLocaleLowerCase();

/** The shortest password accepted anywhere: bootstrap, change-password and the create-admin script. */
export const PASSWORD_MIN = 10;
const PASSWORD_MAX = 400;

/** The reason a password is refused, in Ukrainian for the visitor; undefined when it is acceptable. */
export function passwordProblem(password: string): string | undefined {
  if (password.length < PASSWORD_MIN) return `Пароль має бути від ${PASSWORD_MIN} символів.`;
  if (password.length > PASSWORD_MAX) return `Пароль має бути не довший за ${PASSWORD_MAX} символів.`;
  return undefined;
}

/** File-backed users, scrypt password hashes, and an append-only JSONL audit log. */
export class AuthStore {
  private readonly usersFile: string;
  private readonly auditFile: string;
  private users: User[] = [];

  constructor(usersFile: string, auditFile = join(dirname(usersFile), 'audit.log')) {
    this.usersFile = usersFile;
    this.auditFile = auditFile;
    mkdirSync(dirname(usersFile), { recursive: true });
    // A missing file is a first start. A file that exists but cannot be read as a user list is fatal:
    // treating it as empty would let bootstrap create a new owner and save() would overwrite every account.
    if (existsSync(usersFile)) {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(usersFile, 'utf8'));
      } catch (error) {
        throw new Error(
          `Users file is unreadable (${(error as Error).message}); refusing to start so it is not overwritten: ${usersFile}`,
        );
      }
      if (!isUsersFile(data)) {
        throw new Error(`Users file has no "users" array; refusing to start so it is not overwritten: ${usersFile}`);
      }
      this.users = data.users;
    }
  }

  /**
   * Creates the first owner if the store is empty. Returns the generated password only when the
   * caller did not supply one; the server writes it to a mode-0600 file, never to the log.
   */
  bootstrap(input: { email: string; password?: string }): { created: boolean; generatedPassword?: string } {
    if (this.users.length) return { created: false };
    // A password the caller supplies must pass the same rule as every other; a generated one always does.
    if (input.password !== undefined) {
      const problem = passwordProblem(input.password);
      if (problem) throw new Error(problem);
    }
    const generatedPassword = input.password ?? randomBytes(18).toString('base64url');
    const now = new Date().toISOString();
    this.users.push({
      id: `usr-${randomBytes(6).toString('hex')}`,
      email: normalizeEmail(input.email),
      // The API returns the name, but nothing lets anyone set it; every account is named "Owner".
      name: 'Owner',
      role: 'owner',
      password_hash: hashPassword(generatedPassword),
      created_at: now,
    });
    this.save();
    this.audit({ event: 'user_bootstrap', email: normalizeEmail(input.email), role: 'owner' });
    return { created: true, generatedPassword: input.password === undefined ? generatedPassword : undefined };
  }

  verify(email: string, password: string): User | undefined {
    const user = this.users.find((u) => u.email === normalizeEmail(email) && !u.disabled);
    if (!user) return undefined;
    return verifyPassword(password, user.password_hash) ? user : undefined;
  }

  getById(id: string): User | undefined {
    return this.users.find((u) => u.id === id && !u.disabled);
  }

  setPassword(id: string, password: string): boolean {
    const problem = passwordProblem(password);
    if (problem) throw new Error(problem);
    const user = this.users.find((u) => u.id === id);
    if (!user) return false;
    user.password_hash = hashPassword(password);
    this.save();
    this.audit({ event: 'password_changed', user_id: id, email: user.email });
    return true;
  }

  audit(event: Record<string, unknown>): void {
    mkdirSync(dirname(this.auditFile), { recursive: true });
    appendFileSync(
      this.auditFile,
      JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  private save(): void {
    writeFileAtomicSync(this.usersFile, JSON.stringify({ users: this.users }, null, 2), { mode: 0o600 });
    try {
      chmodSync(this.usersFile, 0o600);
    } catch {
      // best effort on filesystems without POSIX modes
    }
  }
}

export function publicUser(user: User): PublicUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}
