import { extname, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  MANUAL_DIRS,
  isExpired,
  manualLinkItem,
  manualRecordItem,
  manualUploadItem,
  SUPPORTED_UPLOAD,
  type ManualLink,
  type ManualRecord,
} from '../manual.js';
import { itemOrigin, type RawEvent } from '../pipeline.js';
import { listFiles, type LoaderContext } from './common.js';

/**
 * Admin-curated knowledge: Q&A records the administrator typed, and files they uploaded. Indexed
 * with source_type "manual" so retrieval can treat it as authoritative. The conversion of each
 * record, upload and link is in ../manual.ts; this loader reads the files and says what it found.
 */
export async function* manualItems(manualDir: string, ctx: LoaderContext): AsyncGenerator<RawEvent> {
  const root = resolve(manualDir);

  // Each directory is read without its subdirectories; a missing one is nothing, not a problem.
  const records = (await listFiles(join(root, MANUAL_DIRS.records), (name) => name.endsWith('.json'), { recursive: false, links: true })) ?? [];
  for (const { file, rel } of records) {
    const origin = itemOrigin('manual', `${MANUAL_DIRS.records}/${rel}`);
    let event: RawEvent;
    try {
      const rec = JSON.parse(await readFile(file, 'utf8')) as ManualRecord;
      if (!rec.id || !rec.title || !rec.answer) {
        event = { kind: 'skip', origin, reason: 'record missing id, title or answer' };
      } else if (isExpired(rec.valid_until)) {
        event = { kind: 'skip', origin, reason: `expired (valid_until ${rec.valid_until})` };
      } else {
        event = { ...manualRecordItem(rec), origin };
      }
    } catch (e) {
      event = { kind: 'failed', origin, error: (e as Error).message };
    }
    yield event;
  }

  const uploads = (await listFiles(join(root, MANUAL_DIRS.uploads), (name) => SUPPORTED_UPLOAD.has(extname(name).toLowerCase()), { recursive: false, links: true })) ?? [];
  for (const { file, rel } of uploads) {
    let event: RawEvent;
    try {
      const data = new Uint8Array(await readFile(file));
      event = await manualUploadItem(rel, data, {
        maxPages: ctx.config.documents.maxPages,
        ocr: ctx.config.documents.ocr.enabled ? ctx.config.documents.ocr : undefined,
      });
    } catch (e) {
      event = { kind: 'failed', origin: itemOrigin('manual', `${MANUAL_DIRS.uploads}/${rel}`), error: (e as Error).message };
    }
    yield event;
  }

  const links = (await listFiles(join(root, MANUAL_DIRS.links), (name) => name.endsWith('.json'), { recursive: false, links: true })) ?? [];
  for (const { file, rel } of links) {
    const origin = itemOrigin('manual', `${MANUAL_DIRS.links}/${rel}`);
    let event: RawEvent;
    try {
      const rec = JSON.parse(await readFile(file, 'utf8')) as ManualLink;
      if (!rec.id || !rec.url || !rec.content) {
        event = { kind: 'skip', origin, reason: 'link snapshot missing id, url or content' };
      } else {
        event = { ...manualLinkItem(rec), origin };
      }
    } catch (e) {
      event = { kind: 'failed', origin, error: (e as Error).message };
    }
    yield event;
  }
}
