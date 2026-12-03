import { resolve } from 'node:path';
import { AutoTokenizer, env as transformersEnv } from '@huggingface/transformers';

export type TokenCounter = (text: string) => number;

// Fallback for when the real tokenizer is unavailable. Qwen spends about 1 token per 1.6 characters
// of Ukrainian text; dividing by 1.5 counts a little more tokens than that on purpose, so the
// estimate errs towards a shorter prompt (Ollama silently drops the start of an oversized prompt).
const estimate: TokenCounter = (text) => Math.ceil(text.length / 1.5);

/**
 * Counts tokens exactly as the LLM does, so the prompt never exceeds num_ctx: Ollama would
 * silently drop the beginning of the prompt, i.e. the system rules. Falls back to an estimate.
 */
export async function createLlmTokenCounter(
  repo: string | undefined,
  cacheDir: string,
  warn: (message: string) => void,
): Promise<TokenCounter> {
  if (!repo) return estimate;
  try {
    transformersEnv.cacheDir = resolve(cacheDir);
    const tokenizer = await AutoTokenizer.from_pretrained(repo);
    return (text) => tokenizer.encode(text, { add_special_tokens: false }).length;
  } catch (e) {
    warn(`Cannot load LLM tokenizer "${repo}" (${(e as Error).message}); using an estimate.`);
    return estimate;
  }
}
