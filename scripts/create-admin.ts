import { join } from 'node:path';
import { AuthStore, passwordProblem } from '../src/auth/store.js';
import { env } from '../src/config/env.js';

// Same source as the server (src/server.ts): AUTH_DIR from src/config/env.ts, which also loads .env.
// A separate variable here could point at a different users file, and the new admin would not be able to log in.
const password = env.ADMIN_PASSWORD;
if (!password) {
  console.error('Set ADMIN_PASSWORD before creating the owner.');
  process.exit(1);
}
const problem = passwordProblem(password);
if (problem) {
  console.error(problem);
  process.exit(1);
}
const email = env.ADMIN_EMAIL;
const store = new AuthStore(join(env.AUTH_DIR, 'users.json'), join(env.AUTH_DIR, 'audit.log'));
const result = store.bootstrap({ email, password });
console.log(result.created ? `owner created: ${email}` : 'users already exist; nothing changed');
