import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isNotName } from '../../src/chat/verify.js';
import { localeBundleSchema, notNameVocabulary } from '../../src/locale/index.js';

describe('name-guard vocabulary from the locale bundles', () => {
  it('lists every prefix once across the bundles', () => {
    const { prefixes } = notNameVocabulary();
    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes).toHaveLength(new Set(prefixes).size);
  });

  it('rejects a prefixed entry shorter than prefixLength, and the message names the entry', () => {
    const raw = JSON.parse(readFileSync(new URL('../../src/locale/uk.json', import.meta.url), 'utf8'));
    raw.notNames.prefixed.push('нау');
    const result = localeBundleSchema.safeParse(raw);
    expect(result.success).toBe(false);
    const issue = result.success ? undefined : result.error.issues.find((i) => i.message.includes('"нау"'));
    expect(issue?.path).toEqual(['notNames', 'prefixed', raw.notNames.prefixed.length - 1]);
  });
});
