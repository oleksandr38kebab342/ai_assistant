import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertPublicUrl,
  fetchExternal,
  ipv6Groups,
  isBlockedAddress,
  OutboundError,
  outboundDefaults,
  parseExternalUrl,
  pinnedAgent,
  type OutboundErrorCode,
  type Resolver,
  type Transport,
} from '../../src/http/outbound.js';

const PUBLIC = '93.184.216.34';
const pristineDefaults = { ...outboundDefaults };

afterEach(() => {
  Object.assign(outboundDefaults, pristineDefaults);
});

// --- helpers --------------------------------------------------------------------------------------

/** Resolves every name to one address and records the names asked for. */
function everyNameTo(address: string, seen: string[] = []): Resolver {
  return async (hostname) => {
    seen.push(hostname);
    return [{ address, family: address.includes(':') ? 6 : 4 }];
  };
}

/** Resolves only the names it knows; anything else is a test failure, not a silent public answer. */
function namesTo(records: Record<string, string>, seen: string[] = []): Resolver {
  return async (hostname) => {
    seen.push(hostname);
    const address = records[hostname];
    if (!address) throw new Error(`no record for ${hostname} in this test`);
    return [{ address, family: address.includes(':') ? 6 : 4 }];
  };
}

interface Call {
  url: string;
  init: Parameters<Transport>[1];
}

/** A fake HTTP client that records every hop and answers each one from a script. */
function scripted(answer: (call: number, url: string) => Response): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (url, init) => {
    calls.push({ url, init });
    return answer(calls.length - 1, url);
  };
  return { transport, calls };
}

const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });
const page = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** The OutboundError code of a rejection, or 'resolved' / 'unexpected: ...' when the promise did not fail as an OutboundError. */
async function codeOf(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => 'resolved',
    (e: unknown) => (e instanceof OutboundError ? e.code : `unexpected: ${String(e)}`),
  );
}

function syncCodeOf(work: () => unknown): string {
  try {
    work();
  } catch (e) {
    return e instanceof OutboundError ? e.code : `unexpected: ${String(e)}`;
  }
  return 'resolved';
}

// In-process servers on 127.0.0.1 only. Each one records the requests it receives.
interface LocalServer {
  port: number;
  origin: string;
  hits: { url: string; userAgent?: string; host?: string }[];
}

const servers: { close(): Promise<void> }[] = [];

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<LocalServer> {
  const hits: LocalServer['hits'] = [];
  const server: Server = createServer((req, res) => {
    hits.push({ url: req.url ?? '/', userAgent: req.headers['user-agent'], host: req.headers.host });
    res.on('error', () => undefined);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  servers.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  return { port, origin: `http://127.0.0.1:${port}`, hits };
}

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

// --- address policy -------------------------------------------------------------------------------

describe('isBlockedAddress', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '100.127.255.255',
    '198.18.0.1',
    '198.19.255.255',
    '224.0.0.1',
    '239.1.1.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::127.0.0.1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::10.0.0.1',
    '64:ff9b:1::1',
    '2002:7f00:1::1',
    '2001::1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
  ])('lets public %s through', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it('handles brackets and zone ids on literals, and public IPv6 next to the Teredo and 6to4 prefixes', () => {
    expect(isBlockedAddress('[::1]')).toBe(true);
    expect(isBlockedAddress('fe80::1%eth0')).toBe(true);
    expect(isBlockedAddress('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('2001:4860:4860::8888')).toBe(false);
    expect(isBlockedAddress('2002:0808:0808::')).toBe(false);
  });
});

describe('ipv6Groups', () => {
  it('expands the compressed forms to eight 16-bit groups', () => {
    expect(ipv6Groups('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(ipv6Groups('2001:db8::1')).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(ipv6Groups('1:2:3:4:5:6:7::')).toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
    expect(ipv6Groups('FE80::1')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  });

  it('returns undefined for malformed input', () => {
    expect(ipv6Groups('1::2::3')).toBeUndefined();
    expect(ipv6Groups('1:2:3:4:5:6:7:8:9')).toBeUndefined();
    expect(ipv6Groups('1:2:3:4:5:6:7:8::')).toBeUndefined();
    expect(ipv6Groups('12345::')).toBeUndefined();
    expect(ipv6Groups('::ffff:300.1.1.1')).toBeUndefined();
    expect(ipv6Groups('not-an-ip')).toBeUndefined();
  });
});

// --- URL shape ------------------------------------------------------------------------------------

describe('parseExternalUrl and assertPublicUrl', () => {
  it('accepts http and https, as strings or URL objects', () => {
    expect(parseExternalUrl('https://example.com/a?b=1').href).toBe('https://example.com/a?b=1');
    expect(parseExternalUrl('http://example.com').protocol).toBe('http:');
    expect(parseExternalUrl(new URL('https://example.com/x')).href).toBe('https://example.com/x');
  });

  it('rejects other schemes, credentials, empty and unparseable input as invalid_url', () => {
    for (const raw of ['ftp://x/', 'file:///etc/passwd', 'http://user:pass@example.com/', 'not a url', '', 'http://']) {
      expect(syncCodeOf(() => parseExternalUrl(raw)), raw).toBe('invalid_url');
    }
  });

  it('refuses a private literal and a name that resolves to a private address', async () => {
    expect(await codeOf(assertPublicUrl('http://10.0.0.1/'))).toBe('blocked_address');
    expect(await codeOf(assertPublicUrl('https://intranet.test/', { resolve: everyNameTo('192.168.1.10') }))).toBe('blocked_address');
  });

  it('accepts a public name, and returns the parsed URL', async () => {
    const url = await assertPublicUrl('https://example.com/feed', { resolve: everyNameTo(PUBLIC) });
    expect(url).toBeInstanceOf(URL);
    expect(url.href).toBe('https://example.com/feed');
  });

  it('accepts a public IP literal without asking the resolver', async () => {
    const seen: string[] = [];
    const url = await assertPublicUrl(`http://${PUBLIC}/`, { resolve: everyNameTo('10.0.0.1', seen) });
    expect(url.hostname).toBe(PUBLIC);
    expect(seen).toEqual([]);
  });

  it('a stalled resolver ends assertPublicUrl with an OutboundError timeout, as fetchExternal does', async () => {
    const hangs: Resolver = () => new Promise(() => undefined);
    expect(await codeOf(assertPublicUrl('https://slow-dns.test/', { resolve: hangs, timeoutMs: 300 }))).toBe('timeout');
  });

  it('falls back to outboundDefaults.resolve when no resolver is passed (restored after each test)', async () => {
    outboundDefaults.resolve = everyNameTo(PUBLIC);
    expect((await assertPublicUrl('https://example.org/')).hostname).toBe('example.org');
    outboundDefaults.resolve = everyNameTo('10.9.8.7');
    expect(await codeOf(assertPublicUrl('https://example.org/'))).toBe('blocked_address');
  });

  it('the defaults were restored after the previous test', () => {
    expect(outboundDefaults.resolve).toBe(pristineDefaults.resolve);
    expect(outboundDefaults.transport).toBe(pristineDefaults.transport);
  });
});

// --- fetchExternal: refused before any request ----------------------------------------------------

describe('fetchExternal refuses non-public targets before connecting', () => {
  let local: LocalServer;

  beforeAll(async () => {
    local = await serve((_req, res) => send(res, 200, 'reached'));
  });

  it('refuses every loopback spelling and the metadata address, and the local server gets no request', async () => {
    const port = local.port;
    const urls = [
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
      `http://0x7f.1:${port}/`,
      `http://2130706433:${port}/`,
      `http://0177.0.0.1:${port}/`,
      `http://127.1:${port}/`,
      `http://127.0.0.1.:${port}/`,
      `http://１２７.0.0.1:${port}/`,
      `http://[::1]:${port}/`,
      `http://[0:0:0:0:0:0:0:1]:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
      'http://169.254.169.254/',
    ];
    const outcomes: { url: string; code: string }[] = [];
    for (const url of urls) outcomes.push({ url, code: await codeOf(fetchExternal(url)) });
    expect(outcomes).toEqual(urls.map((url) => ({ url, code: 'blocked_address' })));
    expect(local.hits).toEqual([]);
  });

  it('rejects other schemes, credentials and garbage as invalid_url, without a DNS lookup', async () => {
    const seen: string[] = [];
    const urls = ['ftp://x/', 'file:///etc/passwd', 'http://user:pass@example.com/', 'not a url'];
    const outcomes: { url: string; code: string }[] = [];
    for (const url of urls) {
      outcomes.push({ url, code: await codeOf(fetchExternal(url, { resolve: everyNameTo(PUBLIC, seen) })) });
    }
    expect(outcomes).toEqual(urls.map((url) => ({ url, code: 'invalid_url' })));
    expect(seen).toEqual([]);
  });

  it('refuses a name that resolves to a private address, and never calls the transport', async () => {
    const { transport, calls } = scripted(() => page('must not be fetched'));
    expect(await codeOf(fetchExternal('http://internal.test/', { resolve: namesTo({ 'internal.test': '10.0.0.5' }), transport }))).toBe(
      'blocked_address',
    );
    expect(calls).toHaveLength(0);
  });

  it('refuses a mixed answer where one address is public and one is private', async () => {
    const mixed = async () => [
      { address: PUBLIC, family: 4 as const },
      { address: '127.0.0.1', family: 4 as const },
    ];
    const { transport, calls } = scripted(() => page('must not be fetched'));
    expect(await codeOf(fetchExternal('http://mixed.test/', { resolve: mixed, transport }))).toBe('blocked_address');
    expect(calls).toHaveLength(0);
  });

  it('refuses a private IPv6 answer from the resolver', async () => {
    const { transport, calls } = scripted(() => page('must not be fetched'));
    const ula = async () => [{ address: 'fd00::5', family: 6 as const }];
    expect(await codeOf(fetchExternal('https://ula.test/', { resolve: ula, transport }))).toBe('blocked_address');
    expect(calls).toHaveLength(0);
  });

  it('reports a name with no answer, and a resolver failure, as network errors', async () => {
    const { transport, calls } = scripted(() => page('must not be fetched'));
    const empty = async () => [];
    const broken = async () => {
      throw new Error('SERVFAIL');
    };
    expect(await codeOf(fetchExternal('https://empty.test/', { resolve: empty, transport }))).toBe('network');
    expect(await codeOf(fetchExternal('https://broken.test/', { resolve: broken, transport }))).toBe('network');
    expect(calls).toHaveLength(0);
  });
});

// --- redirects ------------------------------------------------------------------------------------

describe('fetchExternal redirects', () => {
  it('refuses a redirect from a public host to loopback, after exactly one request', async () => {
    const { transport, calls } = scripted((n) => (n === 0 ? redirect('http://127.0.0.1/admin') : page('admin')));
    expect(await codeOf(fetchExternal('http://public.test/start', { resolve: everyNameTo(PUBLIC), transport }))).toBe('blocked_address');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://public.test/start');
  });

  it('refuses a redirect to a name that resolves to the metadata address', async () => {
    const seen: string[] = [];
    const resolve = namesTo({ 'public.test': PUBLIC, 'meta.test': '169.254.169.254' }, seen);
    const { transport, calls } = scripted((n) => (n === 0 ? redirect('http://meta.test/latest/meta-data/') : page('metadata')));
    expect(await codeOf(fetchExternal('http://public.test/start', { resolve, transport }))).toBe('blocked_address');
    expect(calls).toHaveLength(1);
    // The redirect target is looked up and its answer refused; the transport never sees it.
    expect(seen).toEqual(['public.test', 'meta.test']);
  });

  it('stops a redirect loop with too_many_redirects after maxRedirects + 1 requests', async () => {
    const { transport, calls } = scripted(() => redirect('http://public.test/loop'));
    expect(await codeOf(fetchExternal('http://public.test/loop', { resolve: everyNameTo(PUBLIC), transport, maxRedirects: 3 }))).toBe(
      'too_many_redirects',
    );
    expect(calls).toHaveLength(4);
  });

  it('with maxRedirects 0 returns the 302 itself, unfollowed', async () => {
    const { transport, calls } = scripted(() => redirect('http://other.test/next'));
    const res = await fetchExternal('http://public.test/start', { resolve: everyNameTo(PUBLIC), transport, maxRedirects: 0 });
    expect(res.status).toBe(302);
    expect(res.ok).toBe(false);
    expect(res.url).toBe('http://public.test/start');
    expect(res.headers.get('location')).toBe('http://other.test/next');
    expect(res.body.byteLength).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('resolves the host once per hop, for a two-redirect chain', async () => {
    const seen: string[] = [];
    const { transport, calls } = scripted((n) => (n === 0 ? redirect('http://b.test/') : n === 1 ? redirect('http://c.test/') : page('done')));
    const res = await fetchExternal('http://a.test/', { resolve: everyNameTo(PUBLIC, seen), transport });
    expect(seen).toEqual(['a.test', 'b.test', 'c.test']);
    expect(calls.map((c) => c.url)).toEqual(['http://a.test/', 'http://b.test/', 'http://c.test/']);
    expect(res.url).toBe('http://c.test/');
    expect(decode(res.body)).toBe('done');
  });

  it('drops authorization and cookies on a cross-origin hop but keeps user-agent', async () => {
    const { transport, calls } = scripted((n) => (n === 0 ? redirect('http://other.test/page') : page('ok')));
    await fetchExternal('http://public.test/start', {
      resolve: everyNameTo(PUBLIC),
      transport,
      headers: { authorization: 'Bearer secret', cookie: 'session=1', accept: 'text/html' },
    });
    expect(calls[0]!.init.headers.authorization).toBe('Bearer secret');
    expect(calls[0]!.init.headers.cookie).toBe('session=1');
    expect(calls[1]!.init.headers).not.toHaveProperty('authorization');
    expect(calls[1]!.init.headers).not.toHaveProperty('cookie');
    expect(calls[1]!.init.headers['user-agent']).toBe('Mozilla/5.0 (compatible; SiteAssistantBot/1.0)');
    expect(calls[1]!.init.headers.accept).toBe('text/html');
  });

  it('keeps authorization on a same-origin redirect', async () => {
    const { transport, calls } = scripted((n) => (n === 0 ? redirect('http://public.test/second') : page('ok')));
    await fetchExternal('http://public.test/first', { resolve: everyNameTo(PUBLIC), transport, headers: { authorization: 'Bearer secret' } });
    expect(calls[1]!.init.headers.authorization).toBe('Bearer secret');
  });
});

// --- privateOrigin, against real local servers ---------------------------------------------

describe('fetchExternal with privateOrigin', () => {
  it('connects to the address it checked, not to a later DNS answer (rebinding), with the real client', async () => {
    const target = await serve((req, res) => send(res, 200, `pinned ${req.headers.host}`));
    // rebind.test is in no DNS: the request can only reach the server through the checked address.
    // The second answer would point elsewhere; it must never be asked for.
    let calls = 0;
    const rebinding: Resolver = async () => (calls++ === 0 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.9.9.9', family: 4 }]);
    const origin = `http://rebind.test:${target.port}`;
    const res = await fetchExternal(`${origin}/`, { privateOrigin: origin, resolve: rebinding });
    expect(decode(res.body)).toBe(`pinned rebind.test:${target.port}`);
    expect(calls).toBe(1);
  });

  it('still refuses link-local, "this network" and multicast addresses for the private origin', async () => {
    for (const address of ['169.254.169.254', '0.0.0.0', '224.0.0.1', 'fe80::1', '::', '::ffff:169.254.169.254']) {
      const { transport, calls } = scripted(() => new Response('x'));
      const origin = 'http://intranet.test';
      expect(await codeOf(fetchExternal(`${origin}/`, { privateOrigin: origin, resolve: everyNameTo(address), transport }))).toBe('blocked_address');
      expect(calls).toHaveLength(0);
    }
  });

  it('allows loopback, RFC 1918, CGNAT and unique-local addresses for the private origin only', async () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.10', '100.64.0.7', 'fd00::5', '::1', '::ffff:10.0.0.1']) {
      const { transport } = scripted(() => new Response('ok', { headers: { 'content-type': 'text/html' } }));
      const origin = 'http://intranet.test';
      expect((await fetchExternal(`${origin}/`, { privateOrigin: origin, resolve: everyNameTo(address), transport })).status).toBe(200);
      expect(await codeOf(fetchExternal('http://other.test/', { privateOrigin: origin, resolve: everyNameTo(address), transport }))).toBe('blocked_address');
    }
  });

  it('reaches a loopback server with the default user-agent, and the custom one when given', async () => {
    const target = await serve((_req, res) => send(res, 200, 'local body'));
    const res = await fetchExternal(`${target.origin}/page`, { privateOrigin: target.origin });
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(decode(res.body)).toBe('local body');
    expect(target.hits[0]!.userAgent).toBe('Mozilla/5.0 (compatible; SiteAssistantBot/1.0)');

    await fetchExternal(`${target.origin}/page`, { privateOrigin: target.origin, userAgent: 'TestAgent/2.0' });
    expect(target.hits[1]!.userAgent).toBe('TestAgent/2.0');
  });

  it('refuses a redirect to a different private origin (another port on loopback)', async () => {
    const other = await serve((_req, res) => send(res, 200, 'other'));
    const first = await serve((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${other.port}/admin` });
      res.end();
    });
    expect(await codeOf(fetchExternal(`${first.origin}/start`, { privateOrigin: first.origin }))).toBe('blocked_address');
    expect(other.hits).toEqual([]);
  });

  it('refuses a redirect to a different private origin named by hostname (localhost)', async () => {
    const other = await serve((_req, res) => send(res, 200, 'other'));
    const first = await serve((_req, res) => {
      res.writeHead(302, { location: `http://localhost:${other.port}/admin` });
      res.end();
    });
    expect(await codeOf(fetchExternal(`${first.origin}/start`, { privateOrigin: first.origin }))).toBe('blocked_address');
    expect(other.hits).toEqual([]);
  });

  it('follows a same-origin redirect, with url at the final hop', async () => {
    const target = await serve((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { location: '/b' });
        res.end();
      } else {
        send(res, 200, 'final');
      }
    });
    const res = await fetchExternal(`${target.origin}/a`, { privateOrigin: target.origin });
    expect(res.url).toBe(`${target.origin}/b`);
    expect(decode(res.body)).toBe('final');
  });
});

// --- size, type and status ------------------------------------------------------------------------

describe('fetchExternal body limits, content type and status', () => {
  it('rejects a 2 MB chunked stream (no content-length) when the cap is 1 MB', async () => {
    const big = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let i = 0; i < 32 && !res.destroyed; i++) res.write(chunk);
      res.end();
    });
    expect(await codeOf(fetchExternal(`${big.origin}/big`, { privateOrigin: big.origin, maxBytes: 1024 * 1024 }))).toBe('too_large');
  });

  it('rejects a declared content-length over the cap before reading the body', async () => {
    const declared = await serve((_req, res) => {
      const size = 2 * 1024 * 1024;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(size) });
      res.end(Buffer.alloc(size, 0x61));
    });
    expect(await codeOf(fetchExternal(`${declared.origin}/big`, { privateOrigin: declared.origin, maxBytes: 1024 * 1024 }))).toBe('too_large');
  });

  it('returns a body under the cap in full', async () => {
    const size = 500 * 1024;
    const expected = Buffer.alloc(size, 0x61);
    const small = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(expected);
    });
    const res = await fetchExternal(`${small.origin}/small`, { privateOrigin: small.origin, maxBytes: 1024 * 1024 });
    expect(res.body.byteLength).toBe(size);
    expect(Buffer.from(res.body).equals(expected)).toBe(true);
  });

  it('treats a body of exactly maxBytes as allowed, and one byte more as too_large', async () => {
    const exact = await serve((_req, res) => send(res, 200, Buffer.alloc(1024, 0x61)));
    const over = await serve((_req, res) => send(res, 200, Buffer.alloc(1025, 0x61)));
    expect((await fetchExternal(`${exact.origin}/`, { privateOrigin: exact.origin, maxBytes: 1024 })).body.byteLength).toBe(1024);
    expect(await codeOf(fetchExternal(`${over.origin}/`, { privateOrigin: over.origin, maxBytes: 1024 }))).toBe('too_large');
  });

  it('refuses a 2xx whose Content-Type does not match accept, before the body is read', async () => {
    const json = await serve((_req, res) => send(res, 200, '{"ok":true}', { 'content-type': 'application/json; charset=utf-8' }));
    expect(await codeOf(fetchExternal(`${json.origin}/data`, { privateOrigin: json.origin, accept: /html/ }))).toBe('unexpected_type');
  });

  it('passes a 2xx whose Content-Type matches accept', async () => {
    const json = await serve((_req, res) => send(res, 200, '{"ok":true}', { 'content-type': 'application/json; charset=utf-8' }));
    const res = await fetchExternal(`${json.origin}/data`, { privateOrigin: json.origin, accept: /json/ });
    expect(decode(res.body)).toBe('{"ok":true}');
  });

  it('returns a 404 as a status, not an error, with an empty body', async () => {
    const missing = await serve((_req, res) => send(res, 404, 'nothing here'));
    const res = await fetchExternal(`${missing.origin}/gone`, { privateOrigin: missing.origin });
    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
    expect(res.body.byteLength).toBe(0);
  });
});

// --- timeouts -------------------------------------------------------------------------------------

describe('fetchExternal timeout', () => {
  it('times out when the server never sends headers', async () => {
    const stalled = await serve(() => undefined);
    const started = performance.now();
    expect(await codeOf(fetchExternal(`${stalled.origin}/slow`, { privateOrigin: stalled.origin, timeoutMs: 300 }))).toBe('timeout');
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('times out when the headers arrive and the body stalls', async () => {
    const stalled = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
    });
    const started = performance.now();
    expect(await codeOf(fetchExternal(`${stalled.origin}/half`, { privateOrigin: stalled.origin, timeoutMs: 300 }))).toBe('timeout');
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('times out when the resolver never answers', async () => {
    const hangs: Resolver = () => new Promise(() => undefined);
    const started = performance.now();
    expect(await codeOf(fetchExternal('https://slow-dns.test/', { resolve: hangs, timeoutMs: 300 }))).toBe('timeout');
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

// --- DNS rebinding protection ---------------------------------------------------------------------

describe('DNS rebinding protection', () => {
  it('pinnedAgent connects to the pinned address for its host, and fails for any other host', async () => {
    const target = await serve((_req, res) => send(res, 200, 'pinned'));
    const agent = pinnedAgent('rebind.test', [{ address: '127.0.0.1', family: 4 }]);
    try {
      const res = await undiciFetch(`http://rebind.test:${target.port}/`, { dispatcher: agent });
      expect(await res.text()).toBe('pinned');
      expect(target.hits[0]!.host).toBe(`rebind.test:${target.port}`);

      const failure = await undiciFetch(`http://other.test:${target.port}/`, { dispatcher: agent }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(TypeError);
      expect((failure as TypeError & { cause?: { code?: string } }).cause?.code).toBe('ENOTFOUND');
      expect(target.hits).toHaveLength(1);
    } finally {
      await agent.close();
    }
  });

  it('hands the transport a pinned dispatcher for a public address, and passes the body through', async () => {
    const { transport, calls } = scripted(() => new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } }));
    const res = await fetchExternal('http://public.test/', { resolve: everyNameTo(PUBLIC), transport });
    expect(res.status).toBe(200);
    expect(decode(res.body)).toBe('ok');
    expect(calls[0]!.init.dispatcher).toBeInstanceOf(Agent);
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(calls[0]!.init.method).toBe('GET');
  });
});
