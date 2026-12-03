import { DEFAULT_LANGUAGE } from '../locale/index.js';
import { turnRules, type TurnRules } from './turn-rules.js';

export interface WeightedQuery {
  text: string;
  weight: number;
}

const SHORT_QUESTION_WORDS = 7;

/**
 * Search queries for one chat turn. A follow-up that points back ("А який у нього телефон?")
 * is searched mainly as a continuation of the previous question; one that names a new topic
 * ("а вартість навчання") is searched on its own, otherwise the old topic drags the results.
 * A follow-up points back when it has an anaphora word of the site language (the anaphora rule of
 * the locale bundle: words that point back at the previous turn instead of naming a new topic), or
 * when it has no word of 4+ letters.
 */
export function turnQueries(question: string, previousQuestion?: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): WeightedQuery[] {
  if (!previousQuestion) return [{ text: question, weight: 1 }];
  const isShort = question.split(/\s+/).filter(Boolean).length <= SHORT_QUESTION_WORDS;
  const refersBack = isShort && ((rules.anaphora?.test(question) ?? false) || !/\p{L}{4,}/u.test(question));
  return [
    { text: question, weight: refersBack ? 0.4 : 1 },
    { text: `${previousQuestion}\n${question}`, weight: refersBack ? 1 : 0.6 },
  ];
}
