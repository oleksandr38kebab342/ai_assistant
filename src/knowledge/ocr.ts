import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createWorker } from 'tesseract.js';
import { renderPageAsImage } from 'unpdf';
import { normalizeText } from './cleaner.js';

export interface OcrOptions {
  /** Tesseract languages, e.g. "ukr+eng". */
  languages: string;
  maxPages: number;
  /** Render scale; 2 is roughly 150 DPI and enough for typed documents. */
  scale: number;
  cacheDir: string;
}

const canvasImport = () => import('@napi-rs/canvas');

/**
 * Bump when the code that turns a page into text changes (rendering, recognition, normalizeText or
 * a tesseract.js upgrade that reads differently), so cached results from the old code are not reused.
 */
const OCR_CODE_VERSION = 1;

/**
 * Cache key of one OCR result: the file, every setting that changes what OCR produces, and the
 * version of the OCR code. Keyed by the file alone, the cache kept serving text recognised under
 * older settings - raising maxPages or the render scale then changed nothing.
 *
 * Version 1 keeps the key format that existed before the version was added: OCR is slow, and an
 * upgrade should not re-read every scanned PDF when the OCR code did not change.
 */
export function ocrCacheKey(data: Uint8Array, options: OcrOptions, codeVersion: number = OCR_CODE_VERSION): string {
  const { languages, scale, maxPages } = options;
  const settings = codeVersion === 1 ? { languages, scale, maxPages } : { languages, scale, maxPages, code: codeVersion };
  return createHash('sha1').update(data).update(JSON.stringify(settings)).digest('hex');
}

/**
 * Reads scanned PDFs (no text layer) by rendering pages to images and running OCR.
 * Results are cached on disk: OCR is slow, but the same file is re-indexed often.
 */
export async function ocrPdf(data: Uint8Array, pages: number, options: OcrOptions): Promise<string> {
  const cacheDir = resolve(options.cacheDir);
  const cacheFile = join(cacheDir, `${ocrCacheKey(data, options)}.txt`);
  if (existsSync(cacheFile)) return readFile(cacheFile, 'utf8');

  const worker = await createWorker(options.languages, 1, { cachePath: cacheDir });
  const texts: string[] = [];
  try {
    for (let page = 1; page <= Math.min(pages, options.maxPages); page++) {
      // renderPageAsImage consumes the buffer, so each page gets its own copy
      const image = await renderPageAsImage(new Uint8Array(data), page, { scale: options.scale, canvasImport });
      const { data: result } = await worker.recognize(Buffer.from(image));
      if (result.text.trim()) texts.push(result.text);
    }
  } finally {
    await worker.terminate();
  }

  const text = normalizeText(texts.join('\n\n'));
  await mkdir(cacheDir, { recursive: true });
  await writeFile(cacheFile, text, 'utf8');
  return text;
}
