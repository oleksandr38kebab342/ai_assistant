/**
 * The one way out to the network for content: every page, sitemap, PDF and CMS response the
 * service reads from another server goes through fetchExternal. LLM and Qdrant clients are not
 * content and have their own configured endpoints.
 *
 * What it guarantees, hop by hop:
 * - only http(s), no credentials in the URL;
 * - the host is resolved once, every address it resolves to is checked against the block-list
 *   (loopback, private, link-local, CGNAT, benchmark, multicast, reserved, and IPv6 forms that
 *   embed an IPv4 address), and the connection is made to exactly those checked addresses, so a
 *   DNS answer that changes between the check and the connect (rebinding) cannot reach inside;
 * - redirects are followed by hand, and each hop is checked the same way;
 * - one timeout covers the whole call (DNS, redirects, body), and the body is capped while it streams.
 *
 * Private networks are allowed only when the caller names one origin for it (`privateOrigin`), an
 * address the administrator wrote into the configuration (a crawler startUrl, a json-api url). Even
 * then only loopback, RFC 1918, CGNAT and unique-local addresses pass; link-local (cloud metadata),
 * "this network", multicast and reserved ranges stay blocked, and the connection is still pinned.
 * Any other origin, a redirect target or a sitemap child included, gets the full block-list.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

/** The crawler's identity on other sites; a site pack or knowledge config may set its own. */
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; SiteAssistantBot/1.0)';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Request headers that may follow a redirect to another origin; the rest (Authorization, cookies, cache validators) stay with the origin they were meant for. */
const PORTABLE_HEADERS = new Set(['accept', 'accept-language', 'user-agent']);

export type OutboundErrorCode =
  | 'invalid_url'
  | 'blocked_address'
  | 'too_many_redirects'
  | 'too_large'
  | 'timeout'
  | 'unexpected_type'
  | 'network';

export class OutboundError extends Error {
  constructor(
    readonly code: OutboundErrorCode,
    message: string,
    /** The URL of the hop that failed (for a refused redirect, its target). */
    readonly url?: string,
    /** For `unexpected_type`: the Content-Type the server sent. */
    readonly contentType?: string,
  ) {
    super(message);
    this.name = 'OutboundError';
  }
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Name to addresses. The default is the system resolver (hosts file included), the one a connect would use. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

/**
 * The HTTP client: GET with manual redirects; `dispatcher` carries the pinned connection. The default
 * is undici's own fetch, the same version as the Agent it is given (Node's global fetch bundles another).
 */
export type Transport = (
  url: string,
  init: { method: 'GET'; redirect: 'manual'; headers: Record<string, string>; signal: AbortSignal; dispatcher?: Agent },
) => Promise<Response>;

export interface FetchExternalOptions {
  /**
   * The one origin ("http://localhost:1337") whose host may resolve to a loopback or private address.
   * Only an origin the administrator configured; never one that came from a visitor, the web admin
   * or a fetched page. Requests to every other origin get the full block-list.
   */
  privateOrigin?: string;
  /** One deadline for the whole call: DNS, every redirect hop and the body. */
  timeoutMs?: number;
  /** Body cap in bytes, enforced on the declared length and on the decoded stream. */
  maxBytes?: number;
  /** Redirect hops followed. 0 returns the 3xx response itself. */
  maxRedirects?: number;
  headers?: Record<string, string>;
  userAgent?: string;
  /** A 2xx answer whose Content-Type does not match fails with `unexpected_type`, before the body is read. */
  accept?: RegExp;
  /** For tests: the DNS resolver. */
  resolve?: Resolver;
  /** For tests: the HTTP client. */
  transport?: Transport;
}

export interface ExternalResponse {
  /** The URL of the last hop. */
  url: string;
  status: number;
  ok: boolean;
  headers: Headers;
  /** The body of a 2xx answer; empty for every other status. */
  body: Uint8Array;
}

// --- Address policy -----------------------------------------------------------------------------

type Range4 = [base: number, bits: number];

const ip4 = (text: string): number => text.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);

/** IPv4 ranges that are not the public internet (RFC 6890 and friends). */
const BLOCKED_V4: Range4[] = (
  [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, cloud metadata
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // TEST-NET-1
    ['192.88.99.0', 24], // 6to4 relay anycast
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // TEST-NET-2
    ['203.0.113.0', 24], // TEST-NET-3
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, broadcast
  ] as const
).map(([base, bits]) => [ip4(base), bits]);

function blockedV4(address: number): boolean {
  return inRanges(address, BLOCKED_V4);
}

/** Eight 16-bit groups of an IPv6 address (no brackets, no zone); undefined when malformed. */
export function ipv6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const embedded = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (embedded) {
    const octets = embedded.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return undefined;
    text = `${text.slice(0, -embedded[0].length)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
  return groups.map((group) => parseInt(group, 16));
}

const v4From = (high: number, low: number): number => high * 65536 + low;

function blockedV6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const zeroUpTo = (n: number) => groups.slice(0, n).every((group) => group === 0);
  const tail = v4From(g6, g7);
  // :: and ::1; ::/96 is IPv4-compatible (deprecated), checked by its embedded address.
  if (zeroUpTo(6)) return tail <= 1 || blockedV4(tail);
  // ::ffff:a.b.c.d (IPv4-mapped) and ::ffff:0:a.b.c.d (IPv4-translated).
  if (zeroUpTo(5) && g5 === 0xffff) return blockedV4(tail);
  if (zeroUpTo(4) && g4 === 0xffff && g5 === 0) return blockedV4(tail);
  // 64:ff9b::/96 (NAT64) and 64:ff9b:1::/48 (local-use NAT64): the gateway reaches the embedded IPv4.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return blockedV4(tail);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  // 2002::/16 (6to4) embeds an IPv4 address in the next 32 bits.
  if (g0 === 0x2002) return blockedV4(v4From(g1, g2));
  // 2001::/32 (Teredo) tunnels to an obfuscated IPv4 address; no content server needs it.
  if (g0 === 0x2001 && g1 === 0) return true;
  // 2001:db8::/32 documentation, 100::/64 discard.
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** Private ranges an administrator may open for a configured source: loopback, RFC 1918, CGNAT. */
const PRIVATE_V4: Range4[] = (
  [
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
  ] as const
).map(([base, bits]) => [ip4(base), bits]);

const inRanges = (address: number, ranges: Range4[]) =>
  ranges.some(([base, bits]) => Math.floor(address / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));

/** The IPv4 address an IPv6 address stands for (mapped, translated, compatible, NAT64), if any. */
function embeddedV4(groups: number[]): number | undefined {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const zeroUpTo = (n: number) => groups.slice(0, n).every((group) => group === 0);
  const tail = v4From(g6, g7);
  if (zeroUpTo(6)) return tail > 1 ? tail : undefined;
  if (zeroUpTo(5) && g5 === 0xffff) return tail;
  if (zeroUpTo(4) && g4 === 0xffff && g5 === 0) return tail;
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return tail;
  return undefined;
}

/** True for a loopback or private address (see PRIVATE_V4; ::1 and fc00::/7 for IPv6). */
function isPrivateNetworkAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const kind = isIP(bare);
  if (kind === 4) return inRanges(ip4(bare), PRIVATE_V4);
  if (kind !== 6) return false;
  const groups = ipv6Groups(bare);
  if (!groups) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  if ((groups[0]! & 0xfe00) === 0xfc00) return true;
  const v4 = embeddedV4(groups);
  return v4 !== undefined && inRanges(v4, PRIVATE_V4);
}

/** True when an IP address (v4 or v6, no brackets) is not a public internet address. Malformed input is blocked. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const kind = isIP(bare);
  if (kind === 4) return blockedV4(ip4(bare));
  if (kind === 6) {
    const groups = ipv6Groups(bare);
    return !groups || blockedV6(groups);
  }
  return true;
}

// --- URL and resolution ---------------------------------------------------------------------------

/**
 * Parses and checks the shape of an outbound URL: http(s), no credentials. The WHATWG parser already
 * turns "0x7f.1", "2130706433" and "017700000001" into 127.0.0.1, so the address check sees the real address.
 */
export function parseExternalUrl(raw: string | URL): URL {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new OutboundError('invalid_url', 'Некоректна адреса.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OutboundError('invalid_url', 'Потрібне посилання http(s).', url.href);
  }
  if (url.username || url.password) {
    throw new OutboundError('invalid_url', 'Адреса не може містити логін і пароль.', url.href);
  }
  if (!url.hostname) throw new OutboundError('invalid_url', 'Некоректна адреса.', url.href);
  return url;
}

const systemResolver: Resolver = async (hostname) => {
  const found = await dnsLookup(hostname, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
};

const undiciTransport: Transport = async (url, init) => (await undiciFetch(url, init)) as unknown as Response;

/**
 * The resolver and client used when a call does not pass its own. Tests that stand in for the network
 * replace these (and restore them); production code never does.
 */
export const outboundDefaults: { resolve: Resolver; transport: Transport } = {
  resolve: systemResolver,
  transport: undiciTransport,
};

function literalAddress(url: URL): ResolvedAddress | undefined {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const kind = isIP(host);
  return kind ? { address: host, family: kind === 6 ? 6 : 4 } : undefined;
}

async function withDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

/** The addresses of the URL's host, every one of them public. Throws `blocked_address` otherwise. */
async function checkedAddresses(url: URL, resolve: Resolver, signal: AbortSignal, allowPrivate = false): Promise<ResolvedAddress[]> {
  const literal = literalAddress(url);
  let addresses: ResolvedAddress[];
  if (literal) {
    addresses = [literal];
  } else {
    try {
      addresses = await withDeadline(resolve(url.hostname), signal);
    } catch (e) {
      if (signal.aborted && (signal.reason as Error | undefined)?.name === 'TimeoutError') {
        throw new OutboundError('timeout', 'Сервер не відповів вчасно.', url.href);
      }
      if (signal.aborted) throw signal.reason;
      throw new OutboundError('network', `Не вдалося знайти сервер ${url.hostname}.`, url.href);
    }
    if (!addresses.length) throw new OutboundError('network', `Не вдалося знайти сервер ${url.hostname}.`, url.href);
  }
  // One private answer is enough to refuse: a mixed answer is the shape of a rebinding attempt.
  const blocked = addresses.find((entry) => isBlockedAddress(entry.address) && !(allowPrivate && isPrivateNetworkAddress(entry.address)));
  if (blocked) {
    throw new OutboundError('blocked_address', 'Адреса веде у внутрішню мережу — вкажіть публічний сайт.', url.href);
  }
  return addresses;
}

/**
 * Checks a URL for a request that must stay on the public internet: shape and every resolved
 * address. For routes that want a clear 400 before they start; fetchExternal checks again at connect.
 */
export async function assertPublicUrl(raw: string | URL, options: Pick<FetchExternalOptions, 'resolve' | 'timeoutMs'> = {}): Promise<URL> {
  const url = parseExternalUrl(raw);
  await checkedAddresses(url, options.resolve ?? outboundDefaults.resolve, AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  return url;
}

/**
 * An agent whose connections go only to the given, already checked addresses. The TLS name is still
 * the URL's host, so certificates are verified as usual.
 */
export function pinnedAgent(hostname: string, addresses: ResolvedAddress[]): Agent {
  const lookup: LookupFunction = (name, options, callback) => {
    const cb = callback as (err: NodeJS.ErrnoException | null, address: string | ResolvedAddress[], family?: number) => void;
    if (name.replace(/^\[|\]$/g, '').toLowerCase() !== hostname.replace(/^\[|\]$/g, '').toLowerCase()) {
      cb(Object.assign(new Error(`unexpected host ${name}`), { code: 'ENOTFOUND' }), '', 0);
      return;
    }
    const wanted = options.family === 4 || options.family === 6 ? addresses.filter((entry) => entry.family === options.family) : addresses;
    if (!wanted.length) {
      cb(Object.assign(new Error(`no address for ${name}`), { code: 'ENOTFOUND' }), '', 0);
      return;
    }
    if (options.all) cb(null, wanted);
    else cb(null, wanted[0]!.address, wanted[0]!.family);
  };
  return new Agent({ connect: { lookup } });
}

// --- The request ----------------------------------------------------------------------------------

async function readCapped(res: Response, maxBytes: number, url: string): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new OutboundError('too_large', `Відповідь більша за ${maxBytes} байт.`, url);
      parts.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

const discard = (res: Response) => res.body?.cancel().catch(() => undefined);

function hopHeaders(base: Record<string, string>, crossOrigin: boolean): Record<string, string> {
  if (!crossOrigin) return base;
  return Object.fromEntries(Object.entries(base).filter(([name]) => PORTABLE_HEADERS.has(name.toLowerCase())));
}

/**
 * GET a URL from another server under the outbound policy (see the module comment). Resolves with
 * the final answer, any status; rejects with OutboundError for a refused address, too many
 * redirects, a body over the cap, a timeout, a Content-Type that `accept` refuses, or a network error.
 */
export async function fetchExternal(raw: string | URL, options: FetchExternalOptions = {}): Promise<ExternalResponse> {
  const first = parseExternalUrl(raw);
  const resolve = options.resolve ?? outboundDefaults.resolve;
  const transport = options.transport ?? outboundDefaults.transport;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const baseHeaders: Record<string, string> = { 'user-agent': options.userAgent ?? DEFAULT_USER_AGENT };
  for (const [name, value] of Object.entries(options.headers ?? {})) baseHeaders[name.toLowerCase()] = value;

  let url = first;
  let agent: Agent | undefined;
  try {
    for (let hop = 0; ; hop++) {
      const sameOrigin = url.origin === first.origin;
      const allowPrivate = options.privateOrigin !== undefined && url.origin === options.privateOrigin;
      agent = pinnedAgent(url.hostname, await checkedAddresses(url, resolve, signal, allowPrivate));
      const res = await transport(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: hopHeaders(baseHeaders, !sameOrigin),
        signal,
        ...(agent ? { dispatcher: agent } : {}),
      });

      if (REDIRECT_STATUSES.has(res.status) && res.headers.get('location') && maxRedirects > 0) {
        await discard(res);
        if (hop >= maxRedirects) throw new OutboundError('too_many_redirects', 'Забагато переадресацій.', url.href);
        const location = res.headers.get('location')!;
        let next: URL;
        try {
          next = parseExternalUrl(new URL(location, url));
        } catch {
          // The error names the target, not this hop: the caller tells a bad redirect from a bad input by it.
          throw new OutboundError('invalid_url', 'Посилання переадресовує на недопустиму адресу.', location);
        }
        await agent?.destroy().catch(() => undefined);
        agent = undefined;
        url = next;
        continue;
      }

      const ok = res.status >= 200 && res.status < 300;
      if (!ok) {
        await discard(res);
        return { url: url.href, status: res.status, ok, headers: res.headers, body: new Uint8Array() };
      }
      if (options.accept && !options.accept.test(res.headers.get('content-type') ?? '')) {
        await discard(res);
        throw new OutboundError('unexpected_type', `Непідтримуваний тип відповіді: ${res.headers.get('content-type') || 'не вказано'}.`, url.href, res.headers.get('content-type') ?? '');
      }
      if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
        await discard(res);
        throw new OutboundError('too_large', `Відповідь більша за ${maxBytes} байт.`, url.href);
      }
      const body = await readCapped(res, maxBytes, url.href);
      return { url: url.href, status: res.status, ok, headers: res.headers, body };
    }
  } catch (e) {
    if (e instanceof OutboundError) throw e;
    if (signal.aborted) throw new OutboundError('timeout', 'Сервер не відповів вчасно.', url.href);
    const cause = (e as Error & { cause?: Error }).cause;
    throw new OutboundError('network', `Не вдалося з'єднатися: ${cause?.message ?? (e as Error).message}`, url.href);
  } finally {
    await agent?.destroy().catch(() => undefined);
  }
}
