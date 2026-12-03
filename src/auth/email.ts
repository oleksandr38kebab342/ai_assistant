import { z } from 'zod';

/** One rule for an e-mail address, used by the env schema and the login form. Accepts a host without a TLD (admin@localhost). */
const EMAIL_PATTERN = /^[^\s@]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
export const emailSchema = z.string().trim().max(320).regex(EMAIL_PATTERN, 'bad email');
