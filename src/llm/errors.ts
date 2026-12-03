/**
 * Why an LLM call failed. 'aborted' means the visitor went away (not a server fault), 'busy' means
 * the generation queue is full or the wait passed its deadline.
 */
type LlmErrorKind = 'busy' | 'timeout' | 'unavailable' | 'aborted';

/**
 * A failed call to the LLM backend, whatever the provider. `kind` tells the HTTP layer how to
 * answer (src/http/errors.ts); `status` is the HTTP status of the backend's answer, when there was one.
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: LlmErrorKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

/** Maps a fetch/stream failure of any backend to an LlmError. */
export function toLlmError(e: unknown, signal: AbortSignal | undefined, timeoutMs: number, unreachable: string): LlmError {
  if (e instanceof LlmError) return e;
  if (signal?.aborted) return new LlmError('Request aborted by client', 'aborted');
  const name = (e as { name?: string } | undefined)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new LlmError(`LLM did not answer within ${timeoutMs} ms`, 'timeout');
  }
  return new LlmError(`${unreachable}: ${(e as Error).message}`, 'unavailable');
}
