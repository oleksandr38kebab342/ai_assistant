import { resolve } from 'node:path';
import {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  env as transformersEnv,
  type PreTrainedModel,
  type PreTrainedTokenizer,
} from '@huggingface/transformers';
import type { ModelDtype } from './embedding.js';

interface RerankerOptions {
  model: string;
  dtype: ModelDtype;
  cacheDir: string;
  /** Pairs scored in one forward pass. */
  batchSize: number;
}

interface RerankCandidate {
  /** Text shown to the reranker, e.g. "<title>\n<chunk text>". */
  text: string;
}

/**
 * Cross-encoder reranker: reads the question and a candidate together, so it can tell
 * "Адміністрація … Директор Шпатар" from a report that merely mentions the word "директор".
 * Bi-encoder embeddings cannot do that — they never see the pair.
 */
export class Reranker {
  private constructor(
    private readonly tokenizer: PreTrainedTokenizer,
    private readonly model: PreTrainedModel,
    private readonly batchSize: number,
  ) {}

  static async create(options: RerankerOptions): Promise<Reranker> {
    transformersEnv.cacheDir = resolve(options.cacheDir);
    const [tokenizer, model] = await Promise.all([
      AutoTokenizer.from_pretrained(options.model),
      AutoModelForSequenceClassification.from_pretrained(options.model, { dtype: options.dtype }),
    ]);
    return new Reranker(tokenizer, model, options.batchSize);
  }

  /** Relevance scores in the order of the given candidates (higher is better). */
  async score(query: string, candidates: RerankCandidate[]): Promise<number[]> {
    const scores: number[] = [];
    for (let i = 0; i < candidates.length; i += this.batchSize) {
      const batch = candidates.slice(i, i + this.batchSize);
      const inputs = this.tokenizer(
        batch.map(() => query),
        { text_pair: batch.map((c) => c.text), padding: true, truncation: true },
      );
      const { logits } = await this.model(inputs);
      for (const row of logits.tolist() as number[][]) scores.push(row[0]!);
    }
    return scores;
  }
}
