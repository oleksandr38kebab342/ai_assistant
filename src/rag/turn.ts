import { expiryFromTags, isExpired } from '../knowledge/manual.js';
import { DEFAULT_LANGUAGE } from '../locale/index.js';
import { turnQueries } from './queries.js';
import { terms } from './sparse.js';
import type { RetrievedChunk, Retriever } from './retrieval.js';
import { turnRules, type TurnRules } from './turn-rules.js';

/** A rule that is absent from the locale bundle never matches. */
function matches(rule: RegExp | undefined, text: string): boolean {
  return rule?.test(text) ?? false;
}

/**
 * Pages that say who holds a role: the staff lists ("teacher") and the biographies of notable
 * graduates ("article"), which is where this site states who heads a department.
 */
const PEOPLE_TYPES = ['teacher', 'article'];
const PEOPLE_CHUNKS = 2;
/**
 * How far below the best general hit a routed chunk may score and still be worth a context slot.
 * Measured over the 27 person questions of the eval set: the two questions the route actually
 * rescues sit 0.015-0.042 below the general top, while pure noise reaches 0.12 below. Both scores
 * are cosine similarities from the same embedder, so they are directly comparable.
 */
const ROUTE_MAX_GAP = 0.05;

/** Admin-curated records added through the admin panel; treated as authoritative. */
const MANUAL_TYPES = ['manual'];
const MANUAL_CHUNKS = 2;
/** A manual record this close to the best site hit (or better) is taken as the answer. */
const MANUAL_GAP = 0.08;
/** Default number of chunks in the context; see maxChunks in retrieveForTurn. */
const DEFAULT_CONTEXT_CHUNKS = 3;
const FOLLOW_UP_WORDS = 7;

/**
 * Levels of study (the studyLevels rule of the locale bundle). A programme overview that names one
 * ("Які магістерські програми?") is about that level only: a bachelor's page that mentions "further
 * study at master's level" is not an answer, and it took the context from the master's page.
 */
function levelsIn(text: string, rules: TurnRules): string[] {
  return Object.keys(rules.studyLevels).filter((level) => matches(rules.studyLevels[level], text));
}

/**
 * One fixed wording for a programme overview, whatever the visitor typed and in whatever language:
 * "What master's programmes…", "Quels programmes de master…" and "Які магістерські програми…" then
 * search and extract the same way and list the same programmes. Each rewrite worded it a little
 * differently, and the small model then found 7, 8 or 9 of the 9. Undefined for any other question.
 * The wording per level is in the locale bundle (overviewQuestions); a language without one gets the
 * question itself, so list extraction still runs.
 */
export function overviewQuestion(question: string, original?: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): string | undefined {
  if (!isProgrammeOverview(question, rules) && !(original !== undefined && isProgrammeOverview(original, rules))) return undefined;
  const levels = levelsIn(original ? `${question} ${original}` : question, rules);
  const wording = levels.length === 1 ? rules.overviewQuestions[levels[0]!] : undefined;
  return wording ?? rules.overviewQuestions.general ?? question;
}

/**
 * The context of a programme overview for one level: pages titled for that level first, then pages
 * with no level in the title that mention it, and no page titled for another level only. Unchanged
 * when the question names no level or several, or when nothing would be left.
 */
export function forStudyLevel(question: string, chunks: RetrievedChunk[], rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): RetrievedChunk[] {
  const asked = levelsIn(question, rules);
  if (asked.length !== 1) return chunks;
  const level = asked[0]!;
  const titled: RetrievedChunk[] = [];
  const mentioning: RetrievedChunk[] = [];
  for (const chunk of chunks) {
    const named = levelsIn(`${chunk.title} ${chunk.source}`, rules);
    if (named.includes(level)) titled.push(chunk);
    else if (named.length === 0 && matches(rules.studyLevels[level], chunk.text)) mentioning.push(chunk);
  }
  return titled.length + mentioning.length ? [...titled, ...mentioning] : chunks;
}
const OVERVIEW_WORDS = 6;
/** Specialty hubs and the departments' programme pages (the "course" source type). */
const PROGRAMME_TYPES = ['course'];
/**
 * All of them: the context budget then keeps what fits. Measured on "Які є спеціальності": the answer
 * named 6 of 16 specialities with 8 pages, 10 with 13. Dropping the hubs (department names only)
 * looked like a saving but cost 3, so they stay.
 */
const PROGRAMME_CHUNKS = 13;

/**
 * "Скільки коштує навчання?" without a level. The prices live in one table per level (master's,
 * bachelor's full and shortened form), and the general search spent two of three context slots on
 * the master's table: asked from a phone, the answer then said bachelor prices "are not in the
 * materials". One chunk from each table answers the question the visitor actually asked.
 */
const PRICE_OVERVIEW_WORDS = 6;
const PRICE_TYPES = ['price'];
/** One chunk per price table: master's, bachelor's full form, bachelor's shortened form. */
const PRICE_CHUNKS = 3;
/**
 * Candidates per table to choose from. The chunk that best matches "скільки коштує навчання" is a
 * table's title block ("Перелік спеціальностей … та вартості навчання"), which in the bachelor's
 * table carries no price at all, so the first chunk with sums is picked instead.
 */
const PRICE_CANDIDATES_PER_TABLE = 6;
/** A sum in hryvnias as the tables print it: "44 000", "37200", "65000". */
const PRICE_SUM = /(?<!\d)\d{2}\s?\d{3}(?!\d)/gu;
const MIN_SUMS = 2;

/**
 * A price question without a level (the priceOverview rule). A question that names a level (namesLevel)
 * is answered by general retrieval, which finds that one table.
 */
export function isPriceOverview(question: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): boolean {
  return matches(rules.priceOverview, question)
    && !matches(rules.namesLevel, question)
    && question.split(/\s+/).filter(Boolean).length <= PRICE_OVERVIEW_WORDS;
}

/**
 * "Хто директор?", "як звати голову профбюро?", "хто очолює вчену раду?" (the personQuestion rule). Stems
 * cover the case forms ("директора", "голові", "очолює").
 */
export function isPersonQuestion(question: string, previousQuestion?: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): boolean {
  if (matches(rules.person, question)) return true;
  // "А його пошта?" after "Хто директор?" is still about that person.
  return previousQuestion !== undefined
    && matches(rules.person, previousQuestion)
    && question.split(/\s+/).filter(Boolean).length <= FOLLOW_UP_WORDS;
}

/**
 * "Які є спеціальності?", "перелік освітніх програм" (the programmeOverview rule). Only short, general
 * questions: one that names a department (namesDepartment), a subject or a price is answered by general
 * retrieval, and eight programme pages in its context would push the page that actually answers it out
 * of the budget. "програм" alone counts too: "Які магістерські програми є?" names the level, not "освітні".
 */
export function isProgrammeOverview(question: string, rules: TurnRules = turnRules(DEFAULT_LANGUAGE)): boolean {
  return matches(rules.programmeOverview, question)
    && !matches(rules.namesDepartment, question)
    && question.split(/\s+/).filter(Boolean).length <= OVERVIEW_WORDS;
}

/** Weight of the visitor's own wording next to its rewrite in the site language (see retrieveForTurn). */
const ORIGINAL_WORDING_WEIGHT = 0.5;

/**
 * Context for one chat turn. A question about who holds a role is also searched among the staff
 * pages alone: over the whole index the institute's statute, which describes the director's powers
 * in dozens of sentences, always outranks the one line on the administration page that names him,
 * and neither the embedding model nor a reranker tells the two apart. Among a handful of staff pages
 * the right one is easy to find. Those chunks go first; the general results follow.
 */
export async function retrieveForTurn(
  retriever: Pick<Retriever, 'retrieve'>,
  question: string,
  previousQuestion?: string,
  /**
   * Chunks that reach the context. Fewer is better for a small model: measured over the six
   * questions whose answer was already in the context and ignored, cutting the context from five
   * to three chunks took them from 2 of 30 runs to 20 of 30. A list question is the exception and
   * keeps its own, wider limit.
   */
  maxChunks = DEFAULT_CONTEXT_CHUNKS,
  /**
   * The visitor's own wording when `question` is its rewrite in the site language. Searched too, at a
   * lower weight: the multilingual embedding still matches it when the translation missed a word.
   */
  original?: string,
  /** The routing rules of the site language (see turn-rules.ts). */
  rules: TurnRules = turnRules(DEFAULT_LANGUAGE),
): Promise<RetrievedChunk[]> {
  // First, not last: Retriever.retrieve reranks by the last query, which stays the site-language wording.
  const queries = [
    ...(original && original !== question ? [{ text: original, weight: ORIGINAL_WORDING_WEIGHT }] : []),
    ...turnQueries(question, previousQuestion, rules),
  ];
  let general = (await retriever.retrieve(queries)).chunks;
  const routed: RetrievedChunk[] = [];
  if (isPersonQuestion(question, previousQuestion, rules)) {
    const found = (await retriever.retrieve(queries, { topK: PEOPLE_CHUNKS, filter: { sourceTypes: PEOPLE_TYPES } })).chunks;
    // A staff page that merely mentions the same words as the question is noise in the first
    // context slot, and the small model answers from the first thing it reads. Only cosine scores
    // (`dense`) compare: a chunk that only the lexical search found has no cosine, so it is left
    // out of the comparison and is not compared against the best general hit.
    const best = Math.max(0, ...general.flatMap((c) => (c.dense === undefined ? [] : [c.dense])));
    // "Хто такий Рябий?" put the Book of Memory first: a page about people looks like the answer
    // to any "who is" question. A routed chunk has to name something the question names.
    // At least half of the question's words: one shared word let the trade-union page in on
    // "Хто відповідає за профорієнтаційну роботу" through "роботу".
    // A follow-up ("А який у нього науковий ступінь?") names nothing itself; who "він" is lives in
    // the previous question, and checked against its own words the administration page was dropped.
    const followUp = !matches(rules.person, question) && previousQuestion !== undefined;
    const asked = new Set(terms(followUp ? previousQuestion : question));
    const needed = Math.ceil(asked.size / 2);
    // The title counts too: a later chunk of a biography lists the awards without repeating the
    // name, which only the document title carries.
    const sharesEnough = (c: RetrievedChunk) => {
      const own = new Set(terms(`${c.title}\n${c.text}`));
      return [...asked].filter((t) => own.has(t)).length >= needed;
    };
    // Measured and rejected: also routing questions that merely name a person ("професор Олег
    // Ангельський"), with more candidates ranked by overlap. Retrieval scores rose (hit@1 80% ->
    // 83%), answers fell (110 -> 107 of 118): the context then held biographies of several similar
    // people, and the model answered about the wrong one - Олег for Павло Ангельський, the student
    // union head for the trade-union head.
    const people = found.filter((c) => (c.dense === undefined || c.dense >= best - ROUTE_MAX_GAP) && sharesEnough(c));
    routed.push(...people);
    // A council page keeps years of minutes below its member list ("Секретар: …" of 2023), retyped
    // by sectionTypes in knowledge.config.json. Once the list from that page is in, they would only
    // contradict it with who held the role back then.
    const listed = new Set(people.map((c) => c.documentId));
    general = general.filter((c) => !listed.has(c.documentId) || PEOPLE_TYPES.includes(c.sourceType));
  }
  if (isPriceOverview(question, rules)) {
    const filter = { sourceTypes: PRICE_TYPES };
    const candidates = (
      await retriever.retrieve(queries, { topK: PRICE_CHUNKS * PRICE_CANDIDATES_PER_TABLE, maxPerDocument: PRICE_CANDIDATES_PER_TABLE, filter })
    ).chunks;
    routed.push(...firstPricedChunkPerTable(candidates).slice(0, PRICE_CHUNKS));
  }
  // Decided on the visitor's own words too: a rewrite can garble the one word that says it is a list.
  const overview = isProgrammeOverview(question, rules) || (original !== undefined && isProgrammeOverview(original, rules));
  if (overview) {
    // One chunk per department, so the answer covers the departments rather than one page in depth.
    const filter = { sourceTypes: PROGRAMME_TYPES };
    routed.push(...(await retriever.retrieve(queries, { topK: PROGRAMME_CHUNKS, maxPerDocument: 1, filter })).chunks);
  }
  // Admin-curated answers are authoritative. If one is a solid match for the question, it leads the
  // context, ahead of anything else. The gate is the same relative-score idea as the people route,
  // a little more generous because a manual record is there on purpose. Searched last but placed
  // first, so it wins any routed site chunk.
  const bestGeneral = Math.max(0, ...general.flatMap((c) => (c.dense === undefined ? [] : [c.dense])));
  const manual = (await retriever.retrieve(queries, { topK: MANUAL_CHUNKS, filter: { sourceTypes: MANUAL_TYPES } })).chunks;
  routed.unshift(
    // Only hand-typed records are authoritative. Uploads and fetched links are still indexed and
    // compete through the general search, but they do not get this front-of-context boost — their
    // text is not hand-written and, for links, comes from an untrusted external page.
    // A lapsed record (past valid_until) is dropped even though it is still in the static index.
    ...manual.filter(
      (c) =>
        !c.tags?.some((t) => t === 'link' || t === 'upload') &&
        (c.dense === undefined || c.dense >= bestGeneral - MANUAL_GAP) &&
        !isExpired(expiryFromTags(c.tags)),
    ),
  );

  const limit = overview ? Math.max(maxChunks, PROGRAMME_CHUNKS) : maxChunks;
  const seen = new Set<string>();
  const unique = (routed.length ? [...routed, ...general] : general).filter((c) => !seen.has(c.id) && Boolean(seen.add(c.id)));
  const merged = overview ? forStudyLevel(original ? `${question} ${original}` : question, unique, rules) : unique;
  // "Де дізнатися вартість…" asks for a page, and the navigation page is exactly that answer.
  // The navigational rule: "Де дізнатися / знайти / подивитися…", the visitor wants the page, not the fact.
  return (matches(rules.navigational, question) ? merged : withHubsLast(merged)).slice(0, limit);
}

/** Per document, in rank order, the first chunk that actually lists prices. */
function firstPricedChunkPerTable(chunks: RetrievedChunk[]): RetrievedChunk[] {
  const picked = new Map<string, RetrievedChunk>();
  for (const chunk of chunks) {
    if (picked.has(chunk.documentId)) continue;
    if ((chunk.text.match(PRICE_SUM) ?? []).length >= MIN_SUMS) picked.set(chunk.documentId, chunk);
  }
  return [...picked.values()];
}

/**
 * Navigation pages (tagged "hub" at indexing, see isHubPage) go behind everything else: they rank well
 * because their few words are exactly the question's words, and they answer nothing. They still
 * fill a slot when there is nothing better.
 */
function withHubsLast(chunks: RetrievedChunk[]): RetrievedChunk[] {
  // Price tables' title blocks are deliberately not demoted here: for "скорочена форма після
  // коледжу" the title block is what tells the model which table the sums belong to. Demoting it
  // turned 2 of 4 correct answers into 0 of 4. Only the overview route skips it (see
  // firstPricedChunkPerTable), because there every table's sums come with their own title.
  const isHub = (c: RetrievedChunk) => c.tags?.includes('hub') ?? false;
  return [...chunks.filter((c) => !isHub(c)), ...chunks.filter(isHub)];
}
