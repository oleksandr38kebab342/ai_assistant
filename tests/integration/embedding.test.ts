import { beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { Embedder } from '../../src/rag/embedding.js';

const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

describe('Embedder (multilingual-e5-small)', () => {
  let embedder: Embedder;

  beforeAll(async () => {
    embedder = await Embedder.create({
      model: env.EMBEDDING_MODEL,
      dtype: env.EMBEDDING_DTYPE,
      batchSize: 8,
      cacheDir: env.MODELS_CACHE_DIR,
    });
  }, 600_000);

  it('produces normalized vectors of the model dimension', async () => {
    const [vector] = await embedder.embedPassages(['Курс англійської мови рівня B2 для дорослих.']);
    expect(embedder.dimension).toBe(384);
    expect(vector).toHaveLength(384);
    expect(Math.sqrt(dot(vector!, vector!))).toBeCloseTo(1, 4);
  });

  it('is deterministic', async () => {
    const [a] = await embedder.embedPassages(['Контакти інституту']);
    const [b] = await embedder.embedPassages(['Контакти інституту']);
    expect(dot(a!, b!)).toBeCloseTo(1, 5);
  });

  it('ranks a relevant passage above unrelated ones', async () => {
    const query = await embedder.embedQuery('Де знаходиться інститут і який у нього телефон?');
    const [contacts, news, rules] = await embedder.embedPassages([
      'Контакти\nАдреса: м. Чернівці, вул. Сторожинецька, 101. Тел: +38 (0372) 54-71-73.',
      'Новини\nСтуденти взяли участь у футбольному турнірі та здобули срібні медалі.',
      'Академічна доброчесність\nПлагіат є порушенням академічної доброчесності.',
    ]);
    expect(dot(query, contacts!)).toBeGreaterThan(dot(query, news!));
    expect(dot(query, contacts!)).toBeGreaterThan(dot(query, rules!));
  });

  it('counts tokens with the model tokenizer', () => {
    expect(embedder.maxTokens).toBe(512);
    expect(embedder.countTokens('Навчально-науковий інститут')).toBeGreaterThan(2);
    expect(embedder.passageOverhead).toBeGreaterThan(2);
  });
});
