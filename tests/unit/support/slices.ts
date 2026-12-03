import type { Env, EnvKey } from '../../../src/config/env.js';
import { resolveAdmin, resolveHttp, resolveStorage } from '../../../src/config/resolve.js';

const noExplicit = new Set<EnvKey>();

/**
 * The slices the server derives from an env object, by the same resolvers the server uses. Tests
 * that used to pass `env` to buildApp pass these, so they see the values production would see.
 */
export function slicesOf(env: Env) {
  return {
    http: resolveHttp(env, undefined, noExplicit),
    adminConfig: resolveAdmin(env),
    storage: resolveStorage(env),
  };
}
