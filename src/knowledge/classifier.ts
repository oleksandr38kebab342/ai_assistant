import type { SourceType } from './types.js';

interface SourceTypeRule {
  pattern: string;
  type: SourceType;
}

export class UrlClassifier {
  private readonly rules: { regex: RegExp; type: SourceType }[];
  private readonly excludes: RegExp[];

  constructor(
    rules: SourceTypeRule[],
    excludes: string[],
    /** Type of a document no rule and no metadata classify. */
    readonly defaultType: SourceType,
  ) {
    this.rules = rules.map((r) => ({ regex: new RegExp(r.pattern, 'u'), type: r.type }));
    this.excludes = excludes.map((p) => new RegExp(p, 'u'));
  }

  /** Type of the first matching rule, if any. */
  match(path: string): SourceType | undefined {
    return this.rules.find((r) => r.regex.test(path))?.type;
  }

  sourceType(path: string): SourceType {
    return this.match(path) ?? this.defaultType;
  }

  isExcluded(path: string): boolean {
    return this.excludes.some((r) => r.test(path));
  }
}

/** Decodes a percent-encoded path; a malformed sequence such as "%zz" is kept as written. */
export function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** "/pro-instytut/kontakty/" -> "pro-instytut/kontakty"; "/" -> "home". */
export function documentIdFromPath(path: string): string {
  const id = decodePath(path)
    .replace(/index\.html?$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return id || 'home';
}

/** First path segment, used as a coarse category ("novyny", "abituriientu", ...). */
export function categoryFromPath(path: string): string {
  return path.split('/').find(Boolean) ?? 'home';
}

/** Normalizes a URL or a path to a site-relative path; an index.html file becomes its directory ("/a/index.html" -> "/a/"). */
export function toSitePath(urlOrPath: string, baseUrl?: string): string {
  const url = new URL(urlOrPath, baseUrl ?? 'http://local.invalid');
  let path = url.pathname.replace(/\/index\.html?$/i, '/');
  if (!path.startsWith('/')) path = `/${path}`;
  return path;
}
