import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentsConfig } from '../../config/knowledge.js';
import { decodePath, documentIdFromPath } from '../classifier.js';
import { fetchExternal, OutboundError, type ExternalResponse } from '../../http/outbound.js';
import { runPipeline, type RawEvent, type RawItem, type SourceEvent } from '../pipeline.js';
import type { LoadResult } from '../types.js';
import { humanizeFileName, readPdf, type LoaderContext } from './common.js';

/** A download answer that is not a 2xx. The status, not the message, says whether the file is gone. */
class DownloadStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

const GENERIC_LINK_TEXT = /^(?:тут|детальніше|завантажити|скачати|переглянути|посилання|читати( далі)?|link|here|download|more|pdf)$/i;

/** Link text usable as a document title, or "" for generic texts and bare URLs. */
function linkTitle(text: string): string {
  const title = text.replace(/^[\s\-–—•*·.,;:]+/, '').replace(/_/g, ' ').trim();
  if (!title || GENERIC_LINK_TEXT.test(title) || /^(?:https?:\/\/|www\.)\S+$/i.test(title)) return '';
  return title;
}

interface LinkRecord {
  url: URL;
  text: string;
  referrerPath: string;
  siteHost: string;
}

interface CacheMeta {
  url: string;
  etag?: string;
  lastModified?: string;
  fetchedAt: number;
}

interface PdfFile {
  data: Uint8Array;
  lastModified?: string;
}

/**
 * Cache metadata of a downloaded PDF, or undefined when the file is damaged. A damaged file means
 * there is no usable cache: the PDF is downloaded again and both cache files are overwritten.
 */
async function readCacheMeta(file: string): Promise<CacheMeta | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<CacheMeta> | null;
    if (parsed && typeof parsed === 'object' && typeof parsed.fetchedAt === 'number') return parsed as CacheMeta;
  } catch {
    // unreadable or not JSON: treated as missing below
  }
  return undefined;
}

function toIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Pages to read from one PDF: the first override whose pattern matches its URL, otherwise the
 * global limit. The global limit exists so that one 300-page file cannot flood the index, so an
 * override is deliberate and per document.
 */
export function pdfPageLimit(url: string, maxPages: number, overrides: { pattern: string; maxPages: number }[]): number {
  return overrides.find((rule) => new RegExp(rule.pattern, 'iu').test(url))?.maxPages ?? maxPages;
}

/**
 * PDF files linked from indexed pages. Same-site files are read from a local mirror when possible,
 * others are downloaded (with an on-disk cache) from explicitly allowed hosts only.
 */
export class LinkedDocuments {
  private readonly links = new Map<string, LinkRecord>();
  private readonly localRoots = new Map<string, string>();
  /** Hosts of private sources (a crawler start page on localhost, say) whose own PDFs may be read from private addresses. */
  private readonly privateHosts = new Set<string>();
  private readonly ownSection?: RegExp;

  constructor(
    private readonly config: DocumentsConfig,
    private readonly ctx: LoaderContext,
  ) {
    this.ownSection = config.ownSection ? new RegExp(config.ownSection, 'u') : undefined;
  }

  /** Files of this host can be read from a local directory instead of being downloaded. */
  addLocalRoot(host: string, dir: string): void {
    this.localRoots.set(host, resolve(dir));
  }

  /**
   * Lets the PDFs of this host, linked from pages of the same host, be read from private addresses.
   * The administrator configured the source the host belongs to; no other host is trusted by it.
   */
  trustPrivateHost(host: string): void {
    this.privateHosts.add(host);
  }

  add(href: string, text: string, pageUrl: string, referrerPath: string): void {
    if (!this.config.followLinks) return;
    let url: URL;
    try {
      url = new URL(href, pageUrl);
    } catch {
      return;
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.pathname.toLowerCase().endsWith('.pdf')) return;
    url.hash = '';
    const siteHost = new URL(pageUrl).host;
    if (!this.isAllowed(url.host, siteHost)) return;

    const label = linkTitle(text);
    const existing = this.links.get(url.href);
    if (existing) {
      if (!existing.text && label) existing.text = label;
      return;
    }
    this.links.set(url.href, { url, text: label, referrerPath, siteHost });
  }

  private isAllowed(host: string, siteHost: string): boolean {
    if (host === siteHost) return true;
    return this.config.allowedHosts.some((pattern) =>
      pattern.startsWith('*.') ? host === pattern.slice(2) || host.endsWith(pattern.slice(1)) : host === pattern,
    );
  }

  /** What the linked PDFs yield: one item per file read, and what went wrong with the others. */
  async *items(): AsyncGenerator<RawEvent> {
    for (const link of this.links.values()) {
      const origin = link.url.href;
      // Set inside the try, yielded after it: a yield never sits in a block that catches this file's errors.
      const events: SourceEvent[] = [];
      let item: RawItem | undefined;
      try {
        const file = (await this.readLocal(link.url)) ?? (await this.download(link, (event) => events.push(event)));
        if (file) {
          const maxPages = pdfPageLimit(origin, this.config.maxPages, this.config.maxPagesByUrl);
          const pdf = await readPdf(file.data, this.config, maxPages);
          if (pdf.pages > maxPages) {
            events.push({ kind: 'warning', message: `${origin}: only the first ${maxPages} of ${pdf.pages} pages are indexed` });
          }
          const sameSite = link.url.host === link.siteHost;
          const path = decodePath(link.url.pathname);
          item = {
            kind: 'item',
            origin,
            path,
            linkedFrom: link.referrerPath,
            body: {
              kind: 'text',
              title: link.text || pdf.title || humanizeFileName(path),
              content: pdf.content,
              pdf: { textPages: pdf.textPages },
            },
            url: sameSite ? path : link.url.href,
            documentId: sameSite ? documentIdFromPath(link.url.pathname) : `${link.url.host}${path}`,
            tags: ['pdf'],
            updatedAt: file.lastModified,
            ownSection: this.ownSection,
          };
        }
      } catch (e) {
        // The file was there but could not be read or parsed: like a failed download, it must not
        // count as removed from the site, or the next update prunes it from the index.
        events.push({ kind: 'failed', origin, error: (e as Error).message });
      }
      yield* events;
      if (item) yield item;
    }
  }

  /** The linked PDFs as a whole result: the pipeline makes the documents. */
  async load(): Promise<LoadResult> {
    return runPipeline(this.items(), this.ctx);
  }

  private async readLocal(url: URL): Promise<PdfFile | undefined> {
    const root = this.localRoots.get(url.host);
    if (!root) return undefined;
    const file = resolve(join(root, decodePath(url.pathname)));
    if (!file.startsWith(root + sep) || !existsSync(file)) return undefined;
    return { data: new Uint8Array(await readFile(file)), lastModified: (await stat(file)).mtime.toISOString() };
  }

  /**
   * A PDF of this site may be read from a private address only when the page that links it is on the
   * same host, and that host is one the administrator trusted. Everything else is block-listed.
   */
  private allowsPrivateNetworks(link: LinkRecord): boolean {
    return this.privateHosts.has(link.url.host) && link.url.host === link.siteHost;
  }

  private async get(link: LinkRecord, headers: Record<string, string>): Promise<ExternalResponse> {
    try {
      return await fetchExternal(link.url, {
        privateOrigin: this.allowsPrivateNetworks(link) ? link.url.origin : undefined,
        timeoutMs: this.config.timeoutMs,
        userAgent: this.config.userAgent,
        headers,
        maxBytes: this.config.maxFileMb * 1024 * 1024,
      });
    } catch (e) {
      if (e instanceof OutboundError && e.code === 'too_large') throw new Error(`larger than ${this.config.maxFileMb} MB`);
      throw e;
    }
  }

  private async download(link: LinkRecord, emit: (event: SourceEvent) => void): Promise<PdfFile | undefined> {
    const url = link.url;
    const cacheDir = resolve(this.config.cacheDir);
    await mkdir(cacheDir, { recursive: true });
    const key = createHash('sha1').update(url.href).digest('hex');
    const dataFile = join(cacheDir, `${key}.pdf`);
    const metaFile = join(cacheDir, `${key}.json`);
    const meta = existsSync(dataFile) && existsSync(metaFile) ? await readCacheMeta(metaFile) : undefined;
    const cached = async (): Promise<PdfFile> => ({
      data: new Uint8Array(await readFile(dataFile)),
      lastModified: toIso(meta?.lastModified),
    });

    if (meta && Date.now() - meta.fetchedAt < this.config.cacheMaxAgeHours * 3_600_000) return cached();

    const headers: Record<string, string> = { Accept: 'application/pdf,*/*' };
    if (meta?.etag) headers['If-None-Match'] = meta.etag;
    if (meta?.lastModified) headers['If-Modified-Since'] = meta.lastModified;
    try {
      if (this.config.delayMs) await sleep(this.config.delayMs);
      const res = await this.get(link, headers);
      if (res.status === 304 && meta) {
        await writeFile(metaFile, JSON.stringify({ ...meta, fetchedAt: Date.now() }));
        return cached();
      }
      if (!res.ok) throw new DownloadStatusError(res.status);
      const data = res.body;
      if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') throw new Error('response is not a PDF');

      const fresh: CacheMeta = {
        url: url.href,
        etag: res.headers.get('etag') ?? undefined,
        lastModified: res.headers.get('last-modified') ?? undefined,
        fetchedAt: Date.now(),
      };
      await writeFile(dataFile, data);
      await writeFile(metaFile, JSON.stringify(fresh));
      return { data, lastModified: toIso(fresh.lastModified) };
    } catch (e) {
      if (meta) {
        emit({ kind: 'warning', message: `${url.href}: ${(e as Error).message}; using the cached copy` });
        return cached();
      }
      const message = (e as Error).message;
      emit({ kind: 'skip', origin: url.href, reason: `download failed: ${message}` });
      // 404/410 means the file is really gone; anything else may be a blip, and treating it as
      // "gone" would purge a document that is still published. Emitted as the incomplete entry itself,
      // not as a failed event: the pipeline would prefix the reason with "read error:", which changes
      // the reported text.
      const gone = e instanceof DownloadStatusError && (e.status === 404 || e.status === 410);
      if (!gone) emit({ kind: 'incomplete', reason: `${url.href}: ${message}` });
      return undefined;
    }
  }
}
