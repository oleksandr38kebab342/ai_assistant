import { resolve } from 'node:path';
import { env as transformersEnv, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';

/**
 * Weight precision of an ONNX model. A repo has to publish the matching file
 * (q8 -> "onnx/model_quantized.onnx", fp16 -> "onnx/model_fp16.onnx", ...) or loading fails with 404.
 */
export type ModelDtype = 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8' | 'q4';

export interface EmbedderOptions {
  model: string;
  dtype: ModelDtype;
  batchSize: number;
  cacheDir: string;
}

const DEFAULT_MAX_TOKENS = 512;

/**
 * Local sentence-embedding model (ONNX via transformers.js). Used only for semantic search,
 * never for generating answers.
 */
export class Embedder {
  private constructor(
    private readonly extractor: FeatureExtractionPipeline,
    readonly model: string,
    /** Part of the index identity: vectors from different precisions must not be mixed. */
    readonly dtype: ModelDtype,
    readonly dimension: number,
    /** Max input tokens including special tokens; longer input is truncated by the model. */
    readonly maxTokens: number,
    private readonly batchSize: number,
    private readonly queryPrefix: string,
    private readonly passagePrefix: string,
  ) {}

  static async create(options: EmbedderOptions): Promise<Embedder> {
    transformersEnv.cacheDir = resolve(options.cacheDir);
    const extractor = await pipeline('feature-extraction', options.model, { dtype: options.dtype });

    const probe = await extractor('test', { pooling: 'mean', normalize: true });
    const dimension = probe.dims.at(-1);
    if (!dimension) throw new Error(`Cannot determine embedding dimension of ${options.model}`);

    const declared = Number(extractor.tokenizer.model_max_length);
    const maxTokens = Number.isFinite(declared) && declared > 0 && declared < 100_000 ? declared : DEFAULT_MAX_TOKENS;

    // E5 models are trained with these prefixes; other model families do not use them.
    const isE5 = /(^|[/-])e5[-_]/i.test(options.model) || /multilingual-e5/i.test(options.model);
    return new Embedder(
      extractor,
      options.model,
      options.dtype,
      dimension,
      maxTokens,
      options.batchSize,
      isE5 ? 'query: ' : '',
      isE5 ? 'passage: ' : '',
    );
  }

  /** Number of tokenizer tokens, without special tokens. */
  countTokens(text: string): number {
    return this.extractor.tokenizer.encode(text, { add_special_tokens: false }).length;
  }

  /** Tokens consumed by the passage prefix and special tokens around every passage. */
  get passageOverhead(): number {
    return this.countTokens(this.passagePrefix) + 2;
  }

  async embedPassages(texts: string[]): Promise<number[][]> {
    return this.embed(texts.map((t) => this.passagePrefix + t));
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embed([this.queryPrefix + text]);
    return vector!;
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const output = await this.extractor(batch, { pooling: 'mean', normalize: true });
      vectors.push(...(output.tolist() as number[][]));
    }
    return vectors;
  }
}
