import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadKnowledgeConfig } from '../../src/config/knowledge.js';

// A missing source folder counts as "not read in full", and "knowledge:index" then refuses to build.
describe('shipped knowledge.config.json', () => {
  it('has every enabled local source folder in the repository', () => {
    const missing = loadKnowledgeConfig('./knowledge.config.json').sources
      .filter((s) => s.enabled && 'path' in s)
      .map((s) => (s as { path: string }).path)
      .filter((path) => !existsSync(path));
    expect(missing).toEqual([]);
  });
});
