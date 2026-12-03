import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// Windows: an antivirus or the search indexer opens a file right after it is written, and a rename
// over it fails with EPERM/EACCES/EBUSY for a few milliseconds. A second write to the same record
// (a repeated question, an approval right after a quarantine) hit that window.
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);
const ATTEMPTS = 8;

let counter = 0;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** renameSync that waits out a file another process holds open for a moment. */
export function renameWithRetry(from: string, to: string, rename: (from: string, to: string) => void = renameSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE.has(code) || attempt >= ATTEMPTS) throw e;
      pause(10 * attempt);
    }
  }
}

/**
 * Writes `file` through a temporary file and a rename, so a crash never leaves it half-written. The
 * temporary name is unique per write: two writers of the same file never share one.
 */
export function writeFileAtomicSync(file: string, data: string, options: { mode?: number } = {}): void {
  const tmp = `${file}.${process.pid}.${++counter}.tmp`;
  try {
    writeFileSync(tmp, data, { encoding: 'utf8', ...(options.mode === undefined ? {} : { mode: options.mode }) });
    if (options.mode !== undefined) chmodSync(tmp, options.mode);
    renameWithRetry(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
