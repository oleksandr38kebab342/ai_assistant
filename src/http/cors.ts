interface OriginMatcher {
  /** True when the Origin header value is one of the allowed origins. */
  matches(origin: string): boolean;
  /** One line per entry that was dropped, for the server log. */
  warnings: string[];
}

interface Wildcard {
  /** "https:" or "http:", with the colon. */
  protocol: string;
  /** The part after "*.", at least two labels: "site.com". */
  suffix: string;
  /** Explicit port, or "" for the scheme's default port. */
  port: string;
}

const WILDCARD_PLACEHOLDER = 'wildcard';

// Second-level zones under a country code that anyone can register in: "*.com.ua" or "*.co.uk" would
// open the API to every site in the zone. Not the full public suffix list, the zones a typo or a
// misunderstanding actually produces; a wildcard on a real registered domain never ends here.
const PUBLIC_SECOND_LEVEL = new Set([
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'co', 'ac', 'ltd', 'plc', 'biz', 'info', 'in', 'or', 'ne', 'go', 'nic',
  // Ukrainian city and region zones (kiev.ua, lviv.ua, cv.ua, ...).
  'kiev', 'kyiv', 'lviv', 'odessa', 'kharkov', 'dp', 'zp', 'cv', 'cn', 'if', 'lg', 'lt', 'rv', 'te', 'uz', 'vn', 'zt',
]);

function isPublicSuffix(suffix: string): boolean {
  const labels = suffix.split('.');
  return labels.length === 2 && /^[a-z]{2}$/.test(labels[1]!) && PUBLIC_SECOND_LEVEL.has(labels[0]!);
}
const WILDCARD_ENTRY = /^(https?):\/\/\*\.(.+)$/i;
const ALL_ORIGINS_ENTRY = /^(https?:\/\/)?\*$/i;

/** A plain origin: scheme, host and optional port, with no path, query, fragment or credentials. */
function parseOrigin(text: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) return undefined;
  return url;
}

/**
 * Compiles a list of origin entries. An entry is either an exact origin ("https://site.com") or a
 * subdomain wildcard ("https://*.site.com"). The wildcard matches any depth of subdomain of site.com
 * with that exact scheme and port, and never site.com itself, nor "evilsite.com" or
 * "site.com.evil.com". A bare "*" (or "http://*", "https://*") is never honoured: it would let any
 * page on the internet call the API from a visitor's browser.
 *
 * Entries that cannot be used are dropped and reported in `warnings`; the matcher still works for
 * the rest. An empty list matches nothing.
 */
export function compileOrigins(list: string[]): OriginMatcher {
  const exact = new Set<string>();
  const wildcards: Wildcard[] = [];
  const warnings: string[] = [];

  for (const raw of list) {
    const entry = raw.trim().replace(/\/$/, '');
    if (entry === '') continue;

    if (ALL_ORIGINS_ENTRY.test(entry)) {
      warnings.push(`CORS entry "${raw}" would allow every origin and is ignored; list the sites explicitly.`);
      continue;
    }

    const wild = WILDCARD_ENTRY.exec(entry);
    if (wild) {
      const host = parseOrigin(`${wild[1]}://${WILDCARD_PLACEHOLDER}.${wild[2]}`);
      const suffix = host?.hostname.slice(WILDCARD_PLACEHOLDER.length + 1) ?? '';
      if (!host || !suffix.includes('.')) {
        warnings.push(`CORS entry "${raw}" is not a valid wildcard; use the form https://*.example.com and name at least two labels.`);
        continue;
      }
      if (isPublicSuffix(suffix)) {
        warnings.push(`CORS entry "${raw}" covers the public zone ${suffix}, every site registered in it; name your own domain, as in https://*.example.${suffix}.`);
        continue;
      }
      wildcards.push({ protocol: host.protocol, suffix, port: host.port });
      continue;
    }

    const origin = parseOrigin(entry);
    if (!origin) {
      warnings.push(`CORS entry "${raw}" is not an origin such as https://example.com; it is ignored.`);
      continue;
    }
    exact.add(origin.origin);
  }

  const matches = (origin: string): boolean => {
    const url = parseOrigin(origin);
    if (!url) return false;
    if (exact.has(url.origin)) return true;
    return wildcards.some(
      (w) =>
        url.protocol === w.protocol &&
        url.port === w.port &&
        url.hostname.length > w.suffix.length + 1 &&
        url.hostname.endsWith(`.${w.suffix}`),
    );
  };

  return { matches, warnings };
}
