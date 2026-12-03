import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeQuestion } from '../../src/chat/normalize.js';
import { localeBundleSchema } from '../../src/locale/index.js';
import { isPersonQuestion, overviewQuestion } from '../../src/rag/turn.js';
import { turnRules, type TurnRules } from '../../src/rag/turn-rules.js';

describe('turnRules("uk") routes Ukrainian questions by their wording', () => {
  const rules = turnRules('uk');
  type Rule = 'person' | 'programmeOverview' | 'namesDepartment' | 'priceOverview' | 'namesLevel' | 'navigational' | 'anaphora';

  it.each<[Rule, string, boolean]>([
    ['person', 'Хто директор інституту?', true],
    ['person', 'Розклад занять на понеділок', false],
    ['programmeOverview', 'Які спеціальності є?', true],
    ['programmeOverview', 'Скільки коштує навчання?', false],
    ['namesDepartment', 'Програми кафедри фізики', true],
    ['namesDepartment', 'Програми інституту', false],
    ['priceOverview', 'Скільки коштує навчання?', true],
    ['priceOverview', 'Хто декан?', false],
    ['namesLevel', 'Вартість навчання в магістратурі', true],
    ['namesLevel', 'Вартість навчання', false],
    ['navigational', 'Де можна знайти розклад?', true],
    ['navigational', 'Який розклад на понеділок?', false],
    ['anaphora', 'А його телефон?', true],
    ['anaphora', 'Телефон деканату', false],
  ])('%s: "%s" -> %s', (rule, question, matches) => {
    expect(rules[rule]?.test(question)).toBe(matches);
  });

  it('knows the study levels in their order, each only by its own words', () => {
    expect(Object.keys(rules.studyLevels)).toEqual(['master', 'bachelor', 'phd']);
    expect(rules.studyLevels.master!.test('магістерська програма')).toBe(true);
    expect(rules.studyLevels.bachelor!.test('бакалаврат')).toBe(true);
    expect(rules.studyLevels.phd!.test('вступ до аспірантури')).toBe(true);
    expect(rules.studyLevels.master!.test('бакалаврат')).toBe(false);
  });
});

describe('turnRules("en")', () => {
  const rules = turnRules('en');

  it('has no routes, no study levels, no wordings and no rewrites', () => {
    expect(rules.person).toBeUndefined();
    expect(rules.programmeOverview).toBeUndefined();
    expect(rules.namesDepartment).toBeUndefined();
    expect(rules.priceOverview).toBeUndefined();
    expect(rules.namesLevel).toBeUndefined();
    expect(rules.navigational).toBeUndefined();
    expect(rules.anaphora).toBeUndefined();
    expect(rules.studyLevels).toEqual({});
    expect(rules.overviewQuestions).toEqual({});
    expect(rules.rewrites).toEqual([]);
  });

  it('leaves a Ukrainian question and a colloquial phrasing unchanged', () => {
    expect(isPersonQuestion('Хто директор?', undefined, rules)).toBe(false);
    expect(normalizeQuestion('скільки йде навчання', rules)).toBe('скільки йде навчання');
  });

  it('gives a regional variant the rules of its primary language, and a language without a bundle no routes', () => {
    expect(turnRules('en-GB')).toBe(rules);
    expect(turnRules('xx')).toEqual(rules);
  });
});

describe('overviewQuestion without fixed wordings', () => {
  it('returns the question itself when the rules have a programme overview but no wording', () => {
    const rules: TurnRules = { ...turnRules('en'), programmeOverview: /programmes/iu };
    expect(overviewQuestion('What programmes are there?', undefined, rules)).toBe('What programmes are there?');
  });
});

describe('localeBundleSchema.retrieval', () => {
  const enBundle = (): Record<string, unknown> => JSON.parse(readFileSync(new URL('../../src/locale/en.json', import.meta.url), 'utf8'));

  it('rejects a personQuestion that does not compile, naming its path', () => {
    const bundle = enBundle();
    bundle.retrieval = { personQuestion: '(' };
    const result = localeBundleSchema.safeParse(bundle);
    expect(result.success).toBe(false);
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    expect(paths.some((path) => path.includes('retrieval.personQuestion'))).toBe(true);
  });

  it('rejects a rewrite pattern that does not compile, naming its index', () => {
    const bundle = enBundle();
    bundle.retrieval = { rewrites: [{ pattern: '[', replacement: 'x' }] };
    const result = localeBundleSchema.safeParse(bundle);
    expect(result.success).toBe(false);
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    expect(paths.some((path) => path.includes('retrieval.rewrites.0.pattern'))).toBe(true);
  });

  it('accepts a bundle whose retrieval section is complete and valid', () => {
    const bundle = enBundle();
    bundle.retrieval = {
      personQuestion: 'director|head',
      studyLevels: { master: 'master' },
      overviewQuestions: { general: 'What programmes are there?' },
      rewrites: [{ pattern: '(a)', replacement: '$1' }],
    };
    expect(localeBundleSchema.safeParse(bundle).success).toBe(true);
  });
});
