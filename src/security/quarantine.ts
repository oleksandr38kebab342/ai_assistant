import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeDocument } from '../knowledge/types.js';
import { writeFileAtomicSync } from '../storage/atomic.js';

interface QuarantinedDocument {
  id: string;
  document: KnowledgeDocument;
  reasons: string[];
  source: string;
  quarantined_at: string;
  attempts: number;
}

interface QuarantineSummary {
  id: string;
  title: string;
  source: string;
  source_type: string;
  reasons: string[];
  quarantined_at: string;
  attempts: number;
  preview: string;
}

const APPROVALS_FILE = 'approved.json';

/** The text the injection scanner reads. Approvals are bound to it, so a changed page is scanned again. */
export function scannedText(document: KnowledgeDocument): string {
  return `${document.title}\n${document.content}`;
}

const fingerprint = (document: KnowledgeDocument): string =>
  createHash('sha256').update(scannedText(document)).digest('hex');

/**
 * One JSON file per suspicious document, keyed by document_id so repeated crawls do not duplicate.
 * Also holds the admin's approvals (approved.json): the review decision lives here, so every loader
 * run sees it, not only the request that made it.
 */
export class QuarantineStore {
  private readonly approvalsFile: string;

  /** Creates no directory: a store that only reads (preview) leaves the disk untouched. */
  constructor(private readonly dir: string) {
    this.approvalsFile = join(dir, APPROVALS_FILE);
  }

  add(document: KnowledgeDocument, reasons: string[]): QuarantinedDocument {
    const id = `qd-${createHash('sha256').update(document.document_id).digest('hex').slice(0, 16)}`;
    const file = join(this.dir, `${id}.json`);
    // A corrupt record is treated as absent and replaced, so one bad file cannot block re-quarantining.
    const existing = this.readRecord(file);
    const record: QuarantinedDocument = {
      id,
      document,
      reasons,
      source: document.url || document.document_id,
      quarantined_at: existing?.quarantined_at ?? new Date().toISOString(),
      attempts: (existing?.attempts ?? 0) + 1,
    };
    this.write(file, record);
    return record;
  }

  /**
   * Records the admin's approval of this exact text. A later change to the page makes it suspicious
   * again and it goes back to the queue: an approval for one text does not cover another.
   */
  approve(document: KnowledgeDocument): void {
    const { approvals, damaged } = this.loadApprovals();
    // Keep the unreadable file for a human instead of overwriting it and losing its entries silently.
    if (damaged) renameSync(this.approvalsFile, `${this.approvalsFile}.damaged-${Date.now()}`);
    approvals.set(document.document_id, fingerprint(document));
    this.write(this.approvalsFile, Object.fromEntries(approvals));
  }

  /** Withdraws an approval, e.g. when indexing the approved document failed. */
  revoke(documentId: string): void {
    const { approvals, damaged } = this.loadApprovals();
    if (damaged || !approvals.delete(documentId)) return;
    this.write(this.approvalsFile, Object.fromEntries(approvals));
  }

  isApproved(document: KnowledgeDocument): boolean {
    return this.loadApprovals().approvals.get(document.document_id) === fingerprint(document);
  }

  get(id: string): QuarantinedDocument | undefined {
    if (!/^qd-[a-f0-9]{16}$/.test(id)) return undefined;
    return this.readRecord(join(this.dir, `${id}.json`));
  }

  /** Parsed record, or undefined when the file is missing or not valid JSON. */
  private readRecord(file: string): QuarantinedDocument | undefined {
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as QuarantinedDocument;
    } catch {
      return undefined;
    }
  }

  /**
   * The approval allowlist. A missing file is empty; a file that cannot be parsed is also treated as
   * empty, so a bad file never approves anything, and `damaged` tells approve() to keep it aside.
   */
  private loadApprovals(): { approvals: Map<string, string>; damaged: boolean } {
    if (!existsSync(this.approvalsFile)) return { approvals: new Map(), damaged: false };
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.approvalsFile, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { approvals: new Map(), damaged: true };
      }
      const entries = Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
      return { approvals: new Map(entries), damaged: false };
    } catch {
      return { approvals: new Map(), damaged: true };
    }
  }

  list(): QuarantineSummary[] {
    if (!existsSync(this.dir)) return [];
    const out: QuarantineSummary[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!/^qd-[a-f0-9]{16}\.json$/.test(name)) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as QuarantinedDocument;
        out.push({
          id: record.id,
          title: record.document.title,
          source: record.source,
          source_type: record.document.source_type,
          reasons: record.reasons,
          quarantined_at: record.quarantined_at,
          attempts: record.attempts,
          preview: record.document.content.slice(0, 400),
        });
      } catch {
        // A corrupt quarantine file should not hide the rest of the queue.
      }
    }
    return out.sort((a, b) => b.quarantined_at.localeCompare(a.quarantined_at));
  }

  remove(id: string): boolean {
    if (!/^qd-[a-f0-9]{16}$/.test(id)) return false;
    const file = join(this.dir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  /** Write to a temporary file and rename it, so a crash never leaves a half-written record. */
  private write(file: string, value: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileAtomicSync(file, JSON.stringify(value, null, 2));
  }
}
