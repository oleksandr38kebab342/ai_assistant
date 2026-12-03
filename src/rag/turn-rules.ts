import { getLocale, primaryLanguage, type LocaleBundle } from '../locale/index.js';

/**
 * The routing rules of the retrieval layer (rag/turn.ts, rag/queries.ts, chat/normalize.ts), compiled
 * from the `retrieval` section of a locale bundle. The rules are those of the site language: the index
 * is written in it, and the search question is rewritten into it before retrieval.
 *
 * A language whose bundle has no `retrieval` section gets no routes: every question goes through general
 * retrieval, a follow-up is recognised only by the "no word of 4+ letters" heuristic, and nothing is
 * rewritten. An absent regex never matches.
 */
export interface TurnRules {
  /** "Who holds a role" questions (turn.ts). */
  person?: RegExp;
  /** A short general programme question (turn.ts). */
  programmeOverview?: RegExp;
  /** A question that names a department; it leaves the programme-overview route. */
  namesDepartment?: RegExp;
  /** A price question without a level (turn.ts). */
  priceOverview?: RegExp;
  /** A question that names a level of study, which keeps it off the price route. */
  namesLevel?: RegExp;
  /** A question asking for the page where something is, not the fact. */
  navigational?: RegExp;
  /** Words that point back at the previous turn (queries.ts). */
  anaphora?: RegExp;
  /** Levels of study, level -> pattern; {} when the bundle has none. */
  studyLevels: Record<string, RegExp>;
  /** The programme-overview wording per level, and under "general"; {} when the bundle has none. */
  overviewQuestions: Record<string, string>;
  /** Colloquial phrasings and their rewrites, applied in order; [] when the bundle has none. */
  rewrites: [RegExp, string][];
}

function compile(retrieval: LocaleBundle['retrieval']): TurnRules {
  const source = (text: string | undefined, flags: string) => (text === undefined ? undefined : new RegExp(text, flags));
  return {
    person: source(retrieval?.personQuestion, 'iu'),
    programmeOverview: source(retrieval?.programmeOverview, 'iu'),
    namesDepartment: source(retrieval?.namesDepartment, 'iu'),
    priceOverview: source(retrieval?.priceOverview, 'iu'),
    namesLevel: source(retrieval?.namesLevel, 'iu'),
    navigational: source(retrieval?.navigational, 'iu'),
    anaphora: source(retrieval?.anaphora, 'iu'),
    studyLevels: Object.fromEntries(
      Object.entries(retrieval?.studyLevels ?? {}).map(([level, pattern]) => [level, new RegExp(pattern, 'iu')]),
    ),
    overviewQuestions: { ...(retrieval?.overviewQuestions ?? {}) },
    rewrites: (retrieval?.rewrites ?? []).map((rule): [RegExp, string] => [new RegExp(rule.pattern, 'giu'), rule.replacement]),
  };
}

const compiled = new Map<string, TurnRules>();

/**
 * The compiled rules of a language, cached per primary language subtag. The regexes are reused across
 * calls, so none of them carries state: only the rewrites are global, and String.replace resets them.
 * Do not mutate the returned object.
 */
export function turnRules(language: string): TurnRules {
  const code = primaryLanguage(language);
  let rules = compiled.get(code);
  if (!rules) {
    rules = compile(getLocale(code).retrieval);
    compiled.set(code, rules);
  }
  return rules;
}
