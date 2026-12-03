export interface SparseVector {
  indices: number[];
  values: number[];
}

// Ukrainian/English function words carry no retrieval signal.
const STOP_WORDS = new Set([
  'або', 'але', 'без', 'бути', 'вам', 'вас', 'від', 'все', 'всі', 'для', 'його', 'їх', 'же', 'зі', 'над', 'при',
  'про', 'під', 'так', 'також', 'те', 'той', 'та', 'ти', 'що', 'чи', 'як', 'яка', 'яке', 'які', 'який', 'це',
  'цей', 'ця', 'ці', 'був', 'була', 'було', 'були', 'бути', 'має', 'мають', 'them', 'and', 'the', 'for', 'with',
  // Two-letter prepositions and particles; one-letter ones ("в", "у", "з") are dropped by length.
  // "Хто відповідає за профорієнтаційну роботу" matched the trade-union page through "за".
  'на', 'до', 'за', 'по', 'із', 'не', 'ні', 'то', 'ще',
  // Question words. They are rare in documents, so IDF weighs them heavily and whichever news item
  // happens to contain "хто" wins "хто директор інституту?" over the page that names the director.
  'хто', 'де', 'коли', 'скільки', 'чому', 'навіщо', 'куди', 'звідки', 'звати', 'імя',
  // "хто такий Рябий": the filler outweighed the surname it accompanies.
  'такий', 'така', 'таке', 'такі'
]);

const STEM_LENGTH = 6;
const BM25_K1 = 1.2;
/** How far chunk length may discount a term match (0 = off, 1 = full BM25 normalization). */
const BM25_B = 0.75;
/**
 * Stand-in for BM25's average document length, counted in terms(). A constant is used instead of a
 * corpus average because the average would drift as documents are added, leaving vectors written by
 * earlier incremental runs incomparable with newer ones. The chunker keeps chunks to a similar size,
 * so the estimate holds: measured over the site mirror, avg 113 terms, median 91, p10-p90 62-191.
 *
 * Measured effect on this corpus (lexical-only, 48 questions with known sources): MRR 0.500 at b=0
 * vs 0.501 at b=0.75, i.e. within noise, because chunking already equalises lengths. Kept for
 * correctness and for corpora where chunks vary more, not as a measured win.
 */
const REFERENCE_LENGTH = 113;

/**
 * Case and number endings of Ukrainian nouns, adjectives and surnames, longest first. Cutting a
 * long word to its first six letters already merges its forms, but a short word was kept whole:
 * "Рябий", "Рябого" and "Рябому" were three different terms, so "рябий" found a student of that
 * name in the dormitory lists and missed every page about the lecturer Павло Рябий.
 */
const ENDINGS = [
  'ього', 'ими', 'ями', 'ами', 'ому', 'ого', 'ій', 'ий', 'ої', 'ою', 'ею', 'єю', 'ям', 'ам', 'ах', 'ях',
  'ів', 'їв', 'ом', 'ем', 'єм', 'их', 'іх', 'а', 'я', 'у', 'ю', 'і', 'и', 'о', 'е', 'є', 'ь', 'ї',
];
/** Shortest stem left after cutting an ending, so that "мова" does not shrink to "м". */
const MIN_STEM = 3;

/**
 * Crude stemming for Slavic languages: the first letters carry the root, so cutting the word
 * makes "директор", "директора" and "директором" match each other.
 */
function stem(word: string): string {
  // Only Cyrillic words get the Ukrainian suffix treatment. Latin words stay as-is so an English,
  // German or Polish site is not mangled by a Ukrainian stemmer; CJK is split per character below.
  if (/^\p{L}+$/u.test(word) && /[а-яіїєґ]/u.test(word)) {
    const ending = ENDINGS.find((e) => word.length - e.length >= MIN_STEM && word.endsWith(e));
    if (ending) word = word.slice(0, -ending.length);
    return word.length > STEM_LENGTH ? word.slice(0, STEM_LENGTH) : word;
  }
  return word;
}

export function terms(text: string): string[] {
  const words =
    text.toLowerCase().normalize('NFC').match(/\p{Script=Han}|[\p{L}\p{M}][\p{L}\p{M}\d'’ʼ-]*|\d+/gu) ?? [];
  const result: string[] = [];
  for (const word of words) {
    const clean = word.replace(/['’ʼ-]/g, '');
    if (clean.length < 2 || STOP_WORDS.has(clean)) continue;
    result.push(stem(clean));
  }
  return result;
}

/** FNV-1a: maps a term to the u32 index Qdrant uses for sparse vectors. */
export function termId(term: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < term.length; i++) {
    hash ^= term.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Lexical vector of a text. Documents get BM25 term-frequency saturation; queries keep a flat
 * weight, because Qdrant applies IDF itself (the collection uses the "idf" modifier).
 */
export function sparseVector(text: string, options: { query?: boolean } = {}): SparseVector {
  const words = terms(text);
  const counts = new Map<number, number>();
  for (const term of words) {
    const id = termId(term);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  // A long chunk mentions more terms simply because it is long, so each match counts for less.
  const lengthNorm = 1 - BM25_B + (BM25_B * words.length) / REFERENCE_LENGTH;
  const indices: number[] = [];
  const values: number[] = [];
  for (const [id, tf] of counts) {
    indices.push(id);
    values.push(options.query ? 1 : (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
  }
  return { indices, values };
}

/**
 * Bump when terms(), stem(), termId() or the weighting in sparseVector() change in a way the
 * tables below do not show. Stored lexical vectors and query vectors must come from the same
 * tokenizer: a mismatch raises no error, it only makes lexical search quietly worse.
 */
const SPARSE_TOKENIZER_VERSION = 1;

/**
 * Everything that decides which term ids and weights a text gets. It is part of the index contract
 * (knowledge/index-contract.ts), so editing a stop word or an ending changes the contract
 * fingerprint without anyone remembering to bump the version.
 */
export const SPARSE_TOKENIZER = {
  version: SPARSE_TOKENIZER_VERSION,
  stopWords: [...STOP_WORDS].sort(),
  endings: ENDINGS,
  stemLength: STEM_LENGTH,
  minStem: MIN_STEM,
  k1: BM25_K1,
  b: BM25_B,
  referenceLength: REFERENCE_LENGTH,
  /** Query vectors carry flat weights and rely on Qdrant's "idf" modifier; see assertLayout. */
  idfModifier: 'idf',
} as const;
