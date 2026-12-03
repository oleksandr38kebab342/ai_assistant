import { DEFAULT_LANGUAGE } from '../locale/index.js';
import { turnRules, type TurnRules } from '../rag/turn-rules.js';

/**
 * Colloquial phrasings that the model reads as something else. Rewritten before both retrieval and
 * generation; the conversation history keeps what the visitor actually typed.
 *
 * "А скільки йде навчання на магістратурі" asks how long the programme lasts. With the price table
 * in the context the model answered with prices in 5 of 5 runs - with and without the earlier turn
 * about prices, so it is the wording, not the dialog. Asked as "скільки триває навчання", the same
 * context gave the duration in 5 of 5. A rule in the system prompt was not an option: three such
 * rules were measured on this model and none helped.
 *
 * The rewrites are the `retrieval.rewrites` entries of the site's locale bundle (uk.json): the rule
 * "скільки йде / іде / займає навчання" -> "скільки триває навчання" is one of them.
 */
export function normalizeQuestion(question: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): string {
  return rules.rewrites.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), question);
}
