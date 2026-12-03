import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One fork per core starves this machine: each worker loads its own ONNX runtime, and with the
    // language model resident the workers died at startup (exit code 134) before running a test.
    // Four is enough to keep the suite under ten seconds.
    pool: 'forks',
    maxWorkers: 4,
    // Integration tests talk to a live Qdrant and load the embedding model.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Parallel work happens in git worktrees under .claude/worktrees; their copies are not this tree's tests.
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
});
