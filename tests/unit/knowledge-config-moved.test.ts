import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadKnowledgeConfig } from '../../src/config/knowledge.js';

/**
 * manualDir and quarantineDir moved to MANUAL_DIR and QUARANTINE_DIR. Zod strips unknown keys, so
 * an existing config keeps them and they stop doing anything. Silence there would point the admin
 * panel and the index at different folders without saying so.
 */
describe('knowledge config: fields that moved to the environment', () => {
  let dir: string;
  let warn: ReturnType<typeof vi.spyOn>;

  const write = (config: Record<string, unknown>): string => {
    const file = join(dir, 'knowledge.config.json');
    const sources = [{ type: 'files', enabled: true, path: dir }];
    writeFileSync(file, JSON.stringify({ sources, ...config }), 'utf8');
    return file;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'knowledge-moved-'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('warns that a leftover manualDir is ignored, and names the environment variable', () => {
    const file = write({ manualDir: './old/manual' });
    const config = loadKnowledgeConfig(file);
    expect('manualDir' in config).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('manualDir');
    expect(message).toContain('MANUAL_DIR');
  });

  it('names both fields when both are left over', () => {
    const file = write({ manualDir: './old/manual', quarantineDir: './old/quarantine' });
    loadKnowledgeConfig(file);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('manualDir');
    expect(message).toContain('quarantineDir');
  });

  it('says nothing about a config that does not carry them', () => {
    loadKnowledgeConfig(write({}));
    expect(warn).not.toHaveBeenCalled();
  });
});
