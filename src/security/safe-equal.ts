import { createHash, timingSafeEqual } from 'node:crypto';

/** Constant-time comparison over fixed-width digests, so the token length does not leak. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
