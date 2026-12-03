/**
 * Reads a named secret, such as the one an `env:NAME` connection string points to. Loaders take a
 * reader as an argument; they never read process.env themselves, so a test can supply its own.
 */
export type SecretReader = (name: string) => string | undefined;

/** The production reader: the process environment, where .env has already been loaded. */
export const envSecret: SecretReader = (name) => process.env[name] || undefined;
