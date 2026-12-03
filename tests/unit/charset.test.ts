import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeHtml } from '../../src/knowledge/charset.js';
import { loadHtmlDir } from './support/loaders.js';
import { cp1251, loaderContext } from './support/fixtures.js';

/** "Про нас" in the three legacy encodings, byte by byte. */
const PRO_NAS_CP1251 = Uint8Array.from([0xcf, 0xf0, 0xee, 0x20, 0xed, 0xe0, 0xf1]);
const PRO_NAS_KOI8U = Uint8Array.from([0xf0, 0xd2, 0xcf, 0x20, 0xce, 0xc1, 0xd3]);
const PRO_NAS_ISO8859_5 = Uint8Array.from([0xbf, 0xe0, 0xde, 0x20, 0xdd, 0xd0, 0xe1]);

/** ASCII markup followed by raw bytes, so the markup and the legacy text are both exact. */
const withHead = (head: string, body: Uint8Array): Uint8Array => Uint8Array.from([...Buffer.from(head, 'latin1'), ...body]);
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

describe('decodeHtml', () => {
  it('reads a windows-1251 page from the charset in Content-Type', () => {
    const bytes = withHead('<html><body><p>', PRO_NAS_CP1251);
    expect(decodeHtml(bytes, 'text/html; charset=windows-1251')).toContain('Про нас');
  });

  it('reads a koi8-u page from <meta charset>', () => {
    const bytes = withHead('<html><head><meta charset="koi8-u"></head><body><p>', PRO_NAS_KOI8U);
    expect(decodeHtml(bytes)).toContain('Про нас');
  });

  it('reads an iso-8859-5 page from <meta http-equiv>, whatever the attribute order and quoting', () => {
    const quoted = withHead('<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-5"></head><body><p>', PRO_NAS_ISO8859_5);
    const unquoted = withHead('<html><head><meta content=text/html;charset=iso-8859-5 http-equiv=content-type></head><body><p>', PRO_NAS_ISO8859_5);
    expect(decodeHtml(quoted)).toContain('Про нас');
    expect(decodeHtml(unquoted)).toContain('Про нас');
  });

  it('reads the encoding of an XML declaration', () => {
    const bytes = withHead('<?xml version="1.0" encoding="windows-1251"?><root>', PRO_NAS_CP1251);
    expect(decodeHtml(bytes)).toContain('Про нас');
  });

  it('a BOM wins over a conflicting header', () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8('<p>Привіт</p>')]);
    expect(decodeHtml(bytes, 'text/html; charset=windows-1251')).toBe('<p>Привіт</p>');
  });

  it('a UTF-16LE BOM decodes the file as UTF-16', () => {
    const bytes = Uint8Array.from([0xff, 0xfe, ...Buffer.from('<p>Привіт</p>', 'utf16le')]);
    expect(decodeHtml(bytes)).toBe('<p>Привіт</p>');
  });

  it('the HTTP header wins over a conflicting meta charset', () => {
    // The meta says koi8-u; the bytes are windows-1251, so only the header reading is right.
    const bytes = withHead('<html><head><meta charset="koi8-u"></head><body><p>', PRO_NAS_CP1251);
    expect(decodeHtml(bytes, 'text/html; charset=windows-1251')).toContain('Про нас');
  });

  it('undeclared bytes that are not valid UTF-8 decode as windows-1251', () => {
    expect(decodeHtml(withHead('<p>', PRO_NAS_CP1251))).toContain('Про нас');
  });

  it('undeclared valid UTF-8 stays UTF-8', () => {
    expect(decodeHtml(utf8('<p>Привіт</p>'), 'text/html')).toBe('<p>Привіт</p>');
  });

  it('an unknown label falls back to utf-8', () => {
    expect(decodeHtml(utf8('<p>Привіт</p>'), 'text/html; charset=x-no-such-charset')).toBe('<p>Привіт</p>');
    expect(decodeHtml(utf8('<meta charset="x-no-such-charset"><p>Привіт</p>'))).toContain('Привіт');
  });

  it('a utf-16 label in a meta tag is ignored, so UTF-8 bytes still decode as UTF-8', () => {
    expect(decodeHtml(utf8('<meta charset="utf-16"><p>Привіт</p>'))).toContain('Привіт');
  });

  it('accepts an ArrayBuffer as well as a typed array', () => {
    const bytes = withHead('<p>', PRO_NAS_CP1251);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    expect(decodeHtml(buffer, 'text/html; charset=windows-1251')).toContain('Про нас');
  });

  it('encodes the Ukrainian letters the way windows-1251 does', () => {
    const text = '<p>Ї і Є Ґ ґ є ї</p>';
    expect(decodeHtml(cp1251(text), 'text/html; charset=windows-1251')).toBe(text);
  });
});

describe('html-dir loader decodes legacy files', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it('reads a windows-1251 mirror page, title and body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'charset-mirror-'));
    dirs.push(dir);
    const file = Buffer.concat([
      Buffer.from('<html lang="uk"><head><meta charset="windows-1251"><title>', 'latin1'),
      Buffer.from(cp1251('Про нас')),
      Buffer.from('</title></head><body><main><p>', 'latin1'),
      Buffer.from(cp1251('Ми працюємо з 1990 року і маємо філії.')),
      Buffer.from('</p></main></body></html>', 'latin1'),
    ]);
    await writeFile(join(dir, 'about.html'), file);

    const result = await loadHtmlDir({ type: 'html-dir', enabled: true, path: dir }, loaderContext());
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]).toMatchObject({ title: 'Про нас' });
    expect(result.documents[0]!.content).toContain('Ми працюємо з 1990 року');
  });
});
