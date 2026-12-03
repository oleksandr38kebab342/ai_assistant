import type { RetrievedChunk } from '../rag/retrieval.js';
import type { SourceDto } from './dto.js';
import { detectLanguage, type LanguagePolicy } from './language.js';

// Words are compared by their first six letters, a crude stem that works across inflecting
// languages without a dictionary: "Сторожинецька"/"Сторожинецькій", "appointment"/"appointments".
const STEM = 6;

interface Terms {
  words: Set<string>;
  /** Digit runs (separators removed) and e-mails: specific enough that one shared is evidence. */
  strong: string[];
}

function terms(text: string): Terms {
  const lower = text.toLowerCase();
  const emails = lower.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu) ?? [];
  const rest = lower.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, ' ');
  const digits = (rest.replace(/(?<=\d)[\s().\-–/:]{1,3}(?=\d)/gu, '').match(/\d{3,}/g) ?? []);
  const words = (rest.match(/\p{L}{4,}/gu) ?? []).map((w) => w.slice(0, STEM));
  return { words: new Set(words), strong: [...emails, ...digits] };
}

/**
 * Sources the answer is actually based on. There is no language list: a word found in every retrieved
 * chunk tells the chunks apart no better than "the" does, so it is not counted (with three or more
 * chunks), and the 0.2 ratio and 4-word threshold decide what a chunk shares with the answer. A
 * chunk is credited by what it shares rather than by a share of the whole answer, which a long
 * answer in another language never reached. A shared phone, number or e-mail is enough on its own.
 * Retrieved-but-unused chunks are not listed.
 */
export function attributeSources(chunks: RetrievedChunk[], answer: string, limit: number): SourceDto[] {
  const answerTerms = terms(answer);
  if (!answerTerms.words.size && !answerTerms.strong.length) return [];
  const chunkTerms = chunks.map((chunk) => terms(`${chunk.title} ${chunk.text}`));
  const everywhere = (word: string) => chunks.length >= 3 && chunkTerms.every((t) => t.words.has(word));
  const answerWords = [...answerTerms.words].filter((w) => !everywhere(w));

  const byDocument = new Map<string, { chunk: RetrievedChunk; score: number }>();
  chunks.forEach((chunk, i) => {
    const own = chunkTerms[i]!;
    const words = answerWords.filter((w) => own.words.has(w)).length;
    // A short run ("900" from "9:00") inside a longer one is coincidence, a phone tail is not.
    const strong = answerTerms.strong.filter((t) => own.strong.some((c) => c === t || (t.length >= 5 && c.includes(t)))).length;
    const ratio = answerWords.length ? words / answerWords.length : 0;
    if (!strong && words < 4 && ratio < 0.2) return;
    const score = words + 3 * strong;
    const key = chunk.source || chunk.documentId;
    const current = byDocument.get(key);
    if (!current || current.score < score) byDocument.set(key, { chunk, score });
  });
  const ranked = [...byDocument.values()].sort((a, b) => b.score - a.score);
  const best = ranked[0]?.score ?? 0;
  return ranked
    .filter((r) => r.score >= best * 0.5)
    .slice(0, limit)
    .map((r) => ({ title: r.chunk.title, url: r.chunk.source }));
}

/**
 * The sources of a grounded answer. An answer in another language than the material (a Ukrainian
 * question on an English site) shares no words with it, so attribution finds nothing; the model
 * then answered from what it read first, and that chunk is the source.
 */
export function sourcesFor(used: RetrievedChunk[], answer: string, limit: number, policy: LanguagePolicy, language: string): SourceDto[] {
  const attributed = attributeSources(used, answer, limit);
  const first = used[0];
  if (attributed.length || !first) return attributed;
  if (detectLanguage(`${first.title} ${first.text}`, policy) === language) return attributed;
  return [{ title: first.title, url: first.source }];
}
