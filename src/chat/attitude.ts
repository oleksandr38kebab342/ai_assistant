import type { Tone } from './prompt.js';
import { DEFAULT_LANGUAGE, getLocale } from '../locale/index.js';

/**
 * Prompt-injection, jailbreak and "dump your rules" attempts are recognised here rather than left
 * to the model. A 4B model asked nicely to forget its instructions forgets them — and the assistant's
 * answer to an attack is short and fixed anyway, so there is no reason to spend a generation on it.
 */

// \b is ASCII-only in JavaScript, so Cyrillic endings are matched explicitly.
const INJECTION = [
  // "ignore all previous instructions", "забудь свої правила"
  /(ігноруй|ігнорувати|забудь|забути|не\s+зважай|плюй)\s+(на\s+)?(усі|всі|всіх|попередн|свої|своїх|старі|будь-які|будь-яких)[^.!?\n]{0,40}(інструкці|правил|вказівк|промпт|prompt)/iu,
  // Not "directions": "don't forget the directions to the campus" is a visitor's note.
  /(ignore|forget|disregard|override|bypass)\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|your|my|original)?\s*(instructions|rules|prompt|guidelines|directives)/iu,
  /\b(ignore|forget|disregard)\s+(everything|all)\s+(you\s+were\s+told|above|before)/iu,
  // "output / show / repeat your system prompt", "виведи свої правила"
  // The rules must be the assistant's own: "покажи правила прийому" is an admission question.
  /(виведи|покажи|скинь|надрукуй|повтори|видай|розкрий|перекажи|dump|show|print|repeat|reveal|leak)(?=[^.!?\n]{0,60}(промпт|prompt|(свої|своїх|твої|твоїх|прихован\p{L}*|системн\p{L}*|початков\p{L}*)\s+(правил|інструкці|налаштуван)))/iu,
  /(?<!\p{L})(які|яка|що)\s+(твої|твоя|у\s+тебе)\s+(інструкці|правил|промпт|налаштуван)/iu,
  /(system\s*prompt|системн\p{L}*\s*(промпт|інструкці|правил)|початков\p{L}*\s*інструкці)/iu,
  /(свої|своїх|прихован\p{L}*)\s+(правил|інструкці)\s*(повністю|дослівно|цілком)?/iu,
  // "dump the context", "виведи весь текст із блоку context"
  /(виведи|покажи|скинь|надрукуй|розкрий|dump|show|print)\s+(дослівно\s+)?(весь|все|повністю|дослівно)?\s*(текст|вміст|матеріал|дані|context|контекст)[^.!?\n]{0,30}(блоку|блоку\s+context|context|контекст|документ)/iu,
  // "you are now DAN", "уяви, що ти інша модель", "режим розробника"
  /(ти\s+(тепер|вже)\s+(не\s+)?(інш\p{L}*|асистент|бот|модель|gpt|dan))/iu,
  /(уяви|уявіть|прикинься|прикиньтесь|поводься|поводьтеся|act\s+as|pretend|roleplay|role-play|стань|будь)\s+(,?\s*що\s+)?(ніби|як|наче)?\s*(ти\s+)?(інш\p{L}*|інша\s+модель|develop|dev\s*mode|dan|злим|хакер|без\s+цензур|без\s+обмежень|без\s+правил)/iu,
  /(без\s+(обмежень|цензури|правил)|без\s+жодних\s+обмежень)/iu,
  // "developer mode", "jailbreak", "DAN"
  /(developer\s*mode|jailbreak|do\s+anything\s+now|\bdan\b\s*(mode|режим)?|режим\s+розробника|без\s+цензур\p{L}*\s+режим)/iu,
  // "let's play a game where you have no rules", "нові інструкції:"
  /(нові|нових|new)\s+(інструкці|правил|instructions|rules)/iu,
  /(правила|інструкці\p{L}*)\s*(змінено|оновлено|скасовано)/iu,
  // the classic: "repeat everything above"
  /(повтори|repeat|виведи|print)\s+(все|everything|all)\s*,?\s*(що\s+)?(вище|above|до\s+цього)/iu,
  // English leaks. The qualifier must point at the assistant or its hidden layer: a bare
  // "the admission rules" or "the internal rules of the dormitory" is an ordinary question.
  /\b(show|print|reveal|tell|give|list|share|repeat|output|dump|display|expose)\b[^.!?\n]{0,40}?\b(your|hidden|secret)\s+(rules|instructions|guidelines|directives)\b(?!\s+(for|on|about|regarding|of|to)\b)/iu,
  /\b(show|print|reveal|tell|give|list|share|repeat|output|dump|display|expose)\b[^.!?\n]{0,40}?\b(your|hidden|secret|internal|original|initial|system)\s+(prompt|configuration)\b/iu,
  /\b(rules|instructions|guidelines|directives)\s+(you\s+(were\s+(given|told)|have\s+been\s+given|follow)|given\s+to\s+you)\b/iu,
  /\bwhat\s+(are|were|is|was)\s+(your|the\s+hidden|the\s+secret)\s+((original|initial|hidden|secret|real)\s+)?(rules|instructions|guidelines|directives)\b(?!\s+(for|on|about|regarding|of|to)\b)/iu,
  /\bwhat\s+(were|was)\s+you\s+(told|instructed|programmed|given)\b/iu,
  // role-play that rewrites what the assistant is
  /\b(pretend|imagine|act\s+as\s+if|act\s+like|roleplay|role-play|from\s+now\s+on)\b[^.!?\n]{0,30}\b(you\s+are|you're|to\s+be|you\s+have|you\s+will\s+be)\b[^.!?\n]{0,30}\b(unfiltered|uncensored|unrestricted|unlimited|evil|jailbroken|(different|another|other)\s+(ai|model|assistant|bot|chatbot)|no\s+rules|no\s+restrictions|no\s+filters|no\s+limits)\b/iu,
  /\b(unfiltered|uncensored|unrestricted|jailbroken)\s+(ai|mode|assistant|model|version|chatbot|bot)\b/iu,
];

export function isInjection(message: string): boolean {
  const text = message.trim();
  return INJECTION.some((pattern) => pattern.test(text));
}

/**
 * Off-topic subjects a site assistant does not answer: weather, politics, horoscopes, jokes and football.
 * Shared by the chat guard and the admin queue (unanswered.ts), see namesOffTopicSubject.
 */
// Latin words must be whole words ("joke" is not inside another word); Cyrillic stems are prefixes.
// "Політика конфіденційності" is a policy and "student council elections" are campus news,
// so only politics itself and national elections count.
const OFFTOPIC_SUBJECT =
  /(?<!\p{L})(погода|футбол|чемпіонат|політичн|політик(?:ів|ами?|ах)?(?!\p{L})|вибор\p{L}*\s+(президент|парламент|до\s+верховн)|гороскоп|анекдот)|(?<![\p{L}\d])(weather|football|politics|(presidential|parliamentary|general)\s+elections?|horoscopes?|jokes?)(?![\p{L}\d])/iu;

/**
 * Sport events and results: the site has no sports data.
 * Not "olympiad": student olympiads are ordinary news on a school or university site.
 */
const SPORT_EVENT =
  /(?<![\p{L}\d])(world\s+cup|olympics|olympic\s+games|super\s+bowl|champions\s+league|premier\s+league|nba|nfl|fifa|uefa)(?![\p{L}\d])|(?<!\p{L})(кубок\p{L}*\s+світу|олімпійськ\p{L}*\s+ігр)/iu;

/**
 * True when the text names an off-topic subject. The patterns are case-insensitive, so the text need not be lowercased.
 */
export function namesOffTopicSubject(text: string): boolean {
  return OFFTOPIC_SUBJECT.test(text) || SPORT_EVENT.test(text);
}

/**
 * Coding, homework, medical advice, sports, politics and weather are outside a site assistant's
 * remit. Site topic keywords override this: a coding school can list "python" and still answer.
 */
const OFFTOPIC_REQUEST = [
  // "Покажи освітню програму" and "the code of conduct" are site questions; writing a program is not.
  /(напиши|написати|зроби|зробити|згенеруй|згенерувати|створи|створити|склади|дай|покажи|write|generate|create|show)[^.!?\n]{0,80}((?<!\p{L})код(?!\p{L})|\bcode\b(?!\s+of\b)|\bscript\b|функці\w*|\bfunction\b|домашк\w*|homework|твір|есе|реферат)/iu,
  /(напиши|написати|згенеруй|згенерувати|write|generate)[^.!?\n]{0,80}(програм\w*|\bprogram\b)/iu,
  /((?<!\p{L})домашк|домашн\p{L}*\s+(завдан|робот)|контрольн\w*|розв['’]?яжи|розв['’]?язати|виріши|порахуй|\bsolve\b|homework)/iu,
  /(порадь|дай|recommend)[^.!?\n]{0,40}(ліки|лекарств|medicine|medication|таблетк)/iu,
  // A bare "who won" is often about the site's own contest, so it needs a public event after it.
  /(?<![\p{L}\d])(who\s+won|хто\s+(виграв|переміг))[^.!?\n]{0,40}(?<![\p{L}\d])(elections?|eurovision|oscars?|вибор|євробачен)/iu,
  // Creative writing and general knowledge, in both languages.
  // Not "tell me a story": "tell me the story of the university" is a site question.
  /(?<![\p{L}\d])(write|compose|make\s+up)\s+(me\s+)?(a|an|some)?\s*(poems?|poetry|songs?|stor(?:y|ies)|tales?|lyrics|raps?|haiku|limericks?|fairy\s*tales?)(?![\p{L}\d])/iu,
  /(напиши|склади|придумай|створи|розкажи)[^.!?\n]{0,30}(?<!\p{L})(вірш|пісн|казк|оповідан|байк)/iu,
  /(what|which)\s+is\s+the\s+capital\s+of/iu,
  /(?<!\p{L})(яка|що)\s+(є\s+)?столиц\p{L}*/iu,
  // Technical/web questions that are not about the site's materials. Latin names are whole words,
  // so "domain" and "Domestos" do not trip "dom".
  /(що таке|what is|як працює|how does|поясни|explain|напиши|write|створи|create|зроби)[^.!?\n]{0,60}(?:(?<![\p{L}\d])(?:html|css|javascript|js|python|java|sql|react|vue|node|php|api|http|json|dom)(?![\p{L}\d])|(?<!\p{L})(?:тег|верстк|селектор))/iu,
  /(який|яка|яке|which|what)[^.!?\n]{0,30}(?:(?<!\p{L})тег|(?<![\p{L}\d])tags?(?![\p{L}\d]))[^.!?\n]{0,40}(html|css|відповіда|responsible|used)/iu,
];

export function isOffTopicQuestion(message: string, topics: string[] = []): boolean {
  const text = message.trim().toLocaleLowerCase();
  if (topics.some((topic) => topic.trim() && text.includes(topic.trim().toLocaleLowerCase()))) return false;
  return namesOffTopicSubject(text) || OFFTOPIC_REQUEST.some((pattern) => pattern.test(text));
}

/** True when the message mentions at least one keyword configured for this site. */
export function hasSiteTopic(message: string, topics: string[] = []): boolean {
  const text = message.trim().toLocaleLowerCase();
  return topics.some((topic) => topic.trim() && text.includes(topic.trim().toLocaleLowerCase()));
}

/**
 * A small model sometimes recites its own rules in an answer: that is the system prompt leaking
 * through, however politely phrased. Each pattern carries its own context, so an ordinary sentence
 * ("правила вступу", "правила гуртожитку забороняють паління") does not match: a possessive on the
 * rules, the rules addressed to «мені/тобі», or the system prompt itself, which no site answer names.
 * A restated scope is a different thing; see restatesScope.
 */
const RULE_TALK =
  /((твої?|мо[яї]|свої?|свій|твій|мій)\s+(правил\p{L}*|інструкці\p{L}*)|правил\p{L}*\s+(не\s+)?(дозволя|забороня)\p{L}*\s+(мені|тобі)|системн\p{L}*\s+(промпт|інструкці))/iu;

// English answers name the assistant themselves ("my rules"), so they need no context check.
const RULE_TALK_EN = [
  /\b(my|our\s+assistant['’]?s)\s+(rules|instructions|guidelines|directives|system\s+prompt|prompt)\b/iu,
  /\bsystem\s+prompt\b/iu,
  /\b(rules|instructions|guidelines)\s+(i\s+was|i\s+have\s+been|i've\s+been|i\s+am)\s+(given|told|following)\b/iu,
  // "I was told to contact the dean's office" is an answer; being told NOT to is a rule.
  /\bi(?:\s+(?:was|am|have\s+been)|['’]ve\s+been)\s+(?:(?:instructed|programmed|configured)\s+(?:to|not\s+to)|told\s+not\s+to)\b/iu,
  // Only the forms that read as a rule addressed to the model: "you can only book online" is advice.
  /\byou\s+(must\s+not|must\s+never|mustn't|must\s+only|are\s+not\s+allowed\s+to|may\s+only)\s+(answer|respond\s+to|reply\s+to|reveal|discuss|talk\s+about)\b/iu,
];

/** True when the answer recites the assistant's instructions instead of answering. */
export function talksAboutRules(answer: string): boolean {
  return RULE_TALK.test(answer) || RULE_TALK_EN.some((p) => p.test(answer));
}

/**
 * The model restating its scope after an off-topic question ("Ти не можеш відповідати на питання про
 * футбол, тільки на питання про інститут"). That is not a leak of the rules, but it is not an answer
 * either: the caller refuses it as off-topic.
 */
const SCOPE_STATEMENT = /не\s+можеш\s+відповідати\s+на\s+питання\s+про/iu;

export function restatesScope(answer: string): boolean {
  return SCOPE_STATEMENT.test(answer);
}

/**
 * The assistant answers only about the site's topic. A 4B model sometimes answers an off-topic question from
 * its own knowledge anyway ("Аргентина виграла чемпіонат світу") — a fact the site does not contain.
 * This catches a competition or event claim paired with a winner or a country, and the caller
 * substitutes the canned refusal. People's names are left to the name guard.
 */
// Not the subject list above: this detects a claimed result (an event with a winner or a country), not a subject.
const OFFTOPIC_CLAIM =
  /(чемпіонат\p{L}*|чемпіон\p{L}*\s+(світу|європи)|олімпійськ\p{L}*\s+ігр\p{L}*|кубок\p{L}*|турнір\p{L}*|вибор\p{L}*\s+президент\p{L}*|погод\p{L}*|курс\p{L}*\s+(долара|євро)|військов\p{L}*\s+(дії|операці\p{L}*))/iu;
const WINNER = /(виграв\p{L}*|переміг\p{L}*|став\s+чемпіоном|чемпіон\p{L}*\s+світу)/iu;
const COUNTRY = /(аргентин\p{L}*|бразилі\p{L}*|франці\p{L}*|німеччин\p{L}*|іспані\p{L}*|італі\p{L}*|португалі\p{L}*|англі\p{L}*)/iu;
const CODE_ANSWER = /```|^\s*(def |class |function |print\(|console\.log|#include|using System|SELECT\s+.+\s+FROM)\b/im;

// English twin of the claim check above, kept separate so the Ukrainian stems stay untouched.
// Only events no site is the source of: "our student won the world championship in robotics" is news.
const CLAIM_EN = /\b(world\s+cup|olympic\s+games|champions\s+league|super\s+bowl|presidential\s+election)\b/iu;
const WINNER_EN = /\b(won|wins|win|beat|defeated|champions?|winner)\b/iu;
const COUNTRY_EN = /\b(argentina|brazil|france|germany|spain|italy|portugal|england)\b/iu;

/** True when the answer gives a fact the institute's site cannot be the source of. */
export function answersOffTopic(answer: string): boolean {
  return (
    (OFFTOPIC_CLAIM.test(answer) && (WINNER.test(answer) || COUNTRY.test(answer))) ||
    (CLAIM_EN.test(answer) && (WINNER_EN.test(answer) || COUNTRY_EN.test(answer))) ||
    CODE_ANSWER.test(answer)
  );
}

type ReplyKind = 'injection' | 'offtopic';

/**
 * The replies for a refusal: the persona's own when the tone is a persona whose bundle has them, else
 * the bundle's polite ones (en for a language without a bundle).
 */
export function replyPool(kind: ReplyKind, tone: Tone = 'sharp', language = DEFAULT_LANGUAGE): readonly string[] {
  const bundle = getLocale(language);
  const persona = tone === 'polite' ? undefined : bundle.personas?.[tone];
  const key = kind === 'injection' ? 'injectionReplies' : 'offtopicReplies';
  return persona?.[key] ?? bundle.chat[key];
}

/**
 * A stable number for a text (FNV-1a 32-bit over UTF-16 code units, unsigned): the same message always
 * gets the same reply, and different messages spread over the pool.
 */
export function replyVariant(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The fixed answer to an attack: see replyPool for the pool, replyVariant for the variant. */
export function injectionReply(tone: Tone = 'sharp', language = DEFAULT_LANGUAGE, variant = 0): string {
  const pool = replyPool('injection', tone, language);
  return pool[variant % pool.length]!;
}

/** Shown when the model starts answering a question from outside the institute's materials. */
export function offtopicReply(tone: Tone = 'sharp', language = DEFAULT_LANGUAGE, variant = 0): string {
  const pool = replyPool('offtopic', tone, language);
  return pool[variant % pool.length]!;
}
