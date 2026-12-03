import type { AccessPolicy } from '../../../src/auth/policy.js';

/** An access policy with only the break-glass token: no password sessions, no extra origins. */
export function tokenPolicy(token: string | undefined, allowToken = true): AccessPolicy {
  return { token, allowToken, allowedOrigins: [] };
}
