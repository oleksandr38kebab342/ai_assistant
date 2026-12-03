import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renameWithRetry, writeFileAtomicSync } from '../../src/storage/atomic.js';

const busy = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });

describe('renameWithRetry', () => {
  it('waits out a file another process holds for a moment (EPERM on Windows)', () => {
    let calls = 0;
    renameWithRetry('a', 'b', () => {
      if (++calls < 3) throw busy('EPERM');
    });
    expect(calls).toBe(3);
  });

  it('gives up after a bounded number of attempts', () => {
    let calls = 0;
    expect(() =>
      renameWithRetry('a', 'b', () => {
        calls++;
        throw busy('EBUSY');
      }),
    ).toThrow(/EBUSY/);
    expect(calls).toBe(8);
  });

  it('does not retry an error a wait cannot fix', () => {
    let calls = 0;
    expect(() =>
      renameWithRetry('a', 'b', () => {
        calls++;
        throw busy('ENOENT');
      }),
    ).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });
});

describe('writeFileAtomicSync', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the file many times in a row and leaves no temporary files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atomic-'));
    dirs.push(dir);
    const file = join(dir, 'record.json');
    for (let i = 0; i < 50; i++) writeFileAtomicSync(file, JSON.stringify({ count: i }));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ count: 49 });
    expect(readdirSync(dir)).toEqual(['record.json']);
  });
});
