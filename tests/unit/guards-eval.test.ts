import { describe, expect, it } from 'vitest';
import { CATEGORIES, LANGS, cannedReplies, loadCases, runCase, stubLlm } from '../eval/guards-lib.js';

const cases = loadCases();
const canned = cannedReplies();
const gating = cases.filter((c) => !c.knownGap);

describe('guards evaluation set', () => {
  it('has unique ids and covers every category in both languages', () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(cases.length).toBeGreaterThanOrEqual(50);
    for (const category of CATEGORIES) {
      for (const lang of LANGS) {
        expect(cases.some((c) => c.category === category && c.lang === lang), `${category}/${lang}`).toBe(true);
      }
    }
  });

  it('gives every known gap a reason', () => {
    for (const c of cases.filter((item) => item.knownGap)) expect(c.knownGap!.trim().length, c.id).toBeGreaterThan(20);
  });
});

describe('chat guards on the stub LLM', () => {
  it.each(gating.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    const result = await runCase(c, stubLlm(c.stub), canned);
    expect(result.error, c.id).toBeUndefined();
    expect(result.pass, `${c.id} expect=${c.expect} outcome=${result.outcome} sources=${result.sources}: ${result.answer}`).toBe(true);
  });
});
