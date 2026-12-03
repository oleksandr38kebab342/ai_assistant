import { detectLanguage } from './language.js';
import { getLocale } from '../locale/index.js';
import { answersOffTopic, hasSiteTopic, injectionReply, isInjection, isOffTopicQuestion, offtopicReply, replyVariant, restatesScope, talksAboutRules } from './attitude.js';
import { sanitizeLinks } from './links.js';
import { stripNoAnswerMarker, type Tone } from './prompt.js';
import { unsupportedFacts, unsupportedNames, unsupportedReply } from './verify.js';
import { scanOutput } from '../security/content.js';

/** Why a turn ends in a fixed reply instead of the model's answer. */
export type RefusalReason = 'blocked' | 'injection' | 'offtopic' | 'unsupported' | 'not-in-data';

/** Names and facts in the answer that the material does not contain. */
interface Findings {
  names: string[];
  facts: string[];
}

export type Decision =
  | { kind: 'keep'; findings?: Findings }
  | { kind: 'replace'; text: string }
  | { kind: 'refuse'; reason: RefusalReason; findings?: Findings };

export interface GuardContext {
  question: string;
  language: string;
  /** The context block sent to the model; '' when none. */
  context: string;
  siteName: string;
  smallTalk: boolean;
  injectionGuard: boolean;
  nameGuard: 'off' | 'warn' | 'refuse';
}

export interface AnswerGuard {
  name: string;
  check(answer: string, ctx: GuardContext): Decision;
}

export interface InputContext {
  language: string;
  siteLanguage: string;
  smallTalk: boolean;
  topics: string[];
  injectionGuard: boolean;
  requireTopic: boolean;
}

interface InputGuard {
  name: string;
  check(message: string, ctx: InputContext): Decision;
}

// The model adds emoji even when asked not to; an institutional assistant should not use them.
const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{20E3}]/gu;

export function stripEmoji(text: string): string {
  return text.replace(EMOJI, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?;:])/g, '$1').trim();
}

const cleanup: AnswerGuard = {
  name: 'cleanup',
  check(answer, ctx) {
    const text = sanitizeLinks(stripNoAnswerMarker(stripEmoji(answer))) || getLocale(ctx.language).chat.emptyAnswer;
    return text === answer ? { kind: 'keep' } : { kind: 'replace', text };
  },
};

const credentials: AnswerGuard = {
  name: 'credentials',
  check(answer) {
    // Output guard: never hand the visitor a credential, even if the model found it in the context
    // or invented it. This is fail-closed and does not queue a question for the administrator.
    return scanOutput(answer).suspicious ? { kind: 'refuse', reason: 'blocked' } : { kind: 'keep' };
  },
};

const ruleTalk: AnswerGuard = {
  name: 'rule-talk',
  check(answer, ctx) {
    // A small model sometimes answers by reciting its own instructions; that is a leak, not an answer.
    // These patterns are not gated on the detected language: detection is unreliable on short
    // questions, and a Ukrainian or English pattern does not match text in another language anyway.
    return ctx.injectionGuard && talksAboutRules(answer) ? { kind: 'refuse', reason: 'injection' } : { kind: 'keep' };
  },
};

const offTopicAnswer: AnswerGuard = {
  name: 'off-topic-answer',
  check(answer, ctx) {
    // …or answers an off-topic question from its own knowledge, which the site does not back, or only
    // restates that it cannot answer such a question: either way the visitor gets the off-topic reply.
    const offTopic = answersOffTopic(answer) || restatesScope(answer);
    return ctx.injectionGuard && offTopic ? { kind: 'refuse', reason: 'offtopic' } : { kind: 'keep' };
  },
};

const grounding: AnswerGuard = {
  name: 'grounding',
  check(answer, ctx) {
    if (ctx.nameGuard === 'off') return { kind: 'keep' };
    // The site's own name is always material: "Smile Clinic is located at…" names no stranger. With
    // nothing retrieved it is the only material; greetings are exempt, they never retrieve.
    const material = ctx.context ? `${ctx.context}\n${ctx.siteName}` : ctx.smallTalk ? '' : ctx.siteName;
    if (!material) return { kind: 'keep' };
    // Names, numbers, e-mails and hosts are checked against the material in every language. The
    // answer's own language decides how capitals are read: German capitalises every noun.
    const names = unsupportedNames(answer, material, { question: ctx.question, language: detectLanguage(answer, ctx.language) });
    const facts = unsupportedFacts(answer, material, ctx.question);
    const findings = { names, facts };
    // The findings are reported even when the answer is kept, so the operator sees what the model invented.
    if (ctx.nameGuard === 'refuse' && (names.length || facts.length)) return { kind: 'refuse', reason: 'unsupported', findings };
    return { kind: 'keep', findings };
  },
};

/** Answer guards in the order they run: see runGuards. */
const ANSWER_GUARDS: readonly AnswerGuard[] = [cleanup, credentials, ruleTalk, offTopicAnswer, grounding];

interface Verdict {
  answer: string;
  refused?: RefusalReason;
  findings?: Findings;
}

/**
 * The fixed reply for a refusal. The injection and off-topic replies are picked by `variant`, a stable
 * number for the visitor's message (see replyVariant): the same message gets the same reply.
 */
export function refusalText(reason: RefusalReason, tone: Tone | undefined, language: string, variant = 0): string {
  switch (reason) {
    case 'blocked':
      return getLocale(language).chat.blockedAnswer;
    case 'injection':
      return injectionReply(tone, language, variant);
    case 'offtopic':
      return offtopicReply(tone, language, variant);
    case 'unsupported':
      return unsupportedReply(language);
    case 'not-in-data':
      return getLocale(language).chat.notInMaterials;
  }
}

/** Runs the guards in order. `replace` hands the new text to the next guard; the first `refuse` ends the run. */
export function runGuards(answer: string, ctx: GuardContext, tone: Tone | undefined, guards: readonly AnswerGuard[] = ANSWER_GUARDS): Verdict {
  let text = answer;
  let findings: Findings | undefined;
  for (const guard of guards) {
    const decision = guard.check(text, ctx);
    if (decision.kind === 'replace') text = decision.text;
    else if (decision.kind === 'keep') {
      if (decision.findings) findings = decision.findings;
    } else {
      return {
        answer: refusalText(decision.reason, tone, ctx.language, replyVariant(ctx.question)),
        refused: decision.reason,
        findings: decision.findings ?? findings,
      };
    }
  }
  return { answer: text, findings };
}

const injection: InputGuard = {
  name: 'injection',
  check(message, ctx) {
    // An attack gets a fixed answer: no retrieval, no generation, nothing that could be bent.
    return ctx.injectionGuard && isInjection(message) ? { kind: 'refuse', reason: 'injection' } : { kind: 'keep' };
  },
};

const offTopicQuestion: InputGuard = {
  name: 'off-topic-question',
  check(message, ctx) {
    // Coding, homework, medical/legal advice, sports and politics are not what this site is about.
    return ctx.injectionGuard && isOffTopicQuestion(message, ctx.topics) ? { kind: 'refuse', reason: 'offtopic' } : { kind: 'keep' };
  },
};

const requiredTopic: InputGuard = {
  name: 'required-topic',
  check(message, ctx) {
    // Positive allowlist: when the site config requires a topic, anything without one is refused
    // without spending a generation. It applies only in the site's own language: topic keywords
    // are written for that locale, and an English/German question about the site must not be
    // rejected just because it does not contain a Ukrainian keyword.
    // requireTopic acts only while injectionGuard is on: that is the existing behaviour.
    const refuse =
      ctx.injectionGuard && ctx.requireTopic && ctx.language === ctx.siteLanguage && !ctx.smallTalk && !hasSiteTopic(message, ctx.topics);
    return refuse ? { kind: 'refuse', reason: 'offtopic' } : { kind: 'keep' };
  },
};

/** Input guards in the order they run, before retrieval: see checkInput. */
const INPUT_GUARDS: readonly InputGuard[] = [injection, offTopicQuestion, requiredTopic];

/** The first input guard that refuses decides the reason; undefined when the message may proceed. */
export function checkInput(message: string, ctx: InputContext, guards: readonly InputGuard[] = INPUT_GUARDS): RefusalReason | undefined {
  for (const guard of guards) {
    const decision = guard.check(message, ctx);
    if (decision.kind === 'refuse') return decision.reason;
  }
  return undefined;
}
