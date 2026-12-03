/**
 * Decodes HTML and XML bytes into text. Older Ukrainian and Russian sites are often windows-1251
 * or koi8-u; read as UTF-8 they turn into mojibake that the parser and the index keep as content.
 */

/** The spec sniffs only the head of the document; a declaration later than this is ignored. */
const SNIFF_BYTES = 4096;

/** `charset=x` inside a Content-Type value or a meta attribute. */
const CHARSET_PARAM = /charset\s*=\s*["']?\s*([A-Za-z0-9_:.\-]+)/i;

/** Canonical encoding name for a label, or undefined when Node's TextDecoder does not know it. */
function encodingFor(label: string): string | undefined {
  try {
    return new TextDecoder(label.trim().toLowerCase()).encoding;
  } catch {
    return undefined;
  }
}

/**
 * Unknown labels and UTF-16 decode as UTF-8. A page that declares UTF-16 in a header or a meta
 * tag is almost always a mislabelled UTF-8 file, and decoding it as UTF-16 yields garbage.
 */
function encodingForLabel(label: string): string {
  const name = encodingFor(label);
  return !name || name.startsWith('utf-16') ? 'utf-8' : name;
}

function bomEncoding(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return undefined;
}

/**
 * The first charset declared in the document head: an XML declaration or a meta tag. UTF-16 labels
 * are skipped, so a later valid declaration can still win.
 */
function sniffDeclaredLabel(bytes: Uint8Array): string | undefined {
  // latin1 maps every byte to one character, so the regexes see the ASCII declarations intact
  // whatever the page's real encoding is.
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, SNIFF_BYTES));
  for (const [tag] of head.matchAll(/<\?xml\b[^>]*>|<meta\b[^>]*>/gi)) {
    let label: string | undefined;
    if (tag.startsWith('<?xml')) {
      label = /\bencoding\s*=\s*["']?\s*([A-Za-z0-9_:.\-]+)/i.exec(tag)?.[1];
    } else if (/http-equiv\s*=\s*["']?\s*content-type/i.test(tag) || /\scharset\s*=/i.test(tag)) {
      label = CHARSET_PARAM.exec(tag)?.[1];
    }
    if (!label || encodingFor(label)?.startsWith('utf-16')) continue;
    return label;
  }
  return undefined;
}

function decodeAs(encoding: string, bytes: Uint8Array): string {
  return new TextDecoder(encoding).decode(bytes);
}

/**
 * Undeclared bytes: valid UTF-8 is taken as UTF-8. Anything else is most likely a legacy Cyrillic
 * page without a declaration, and windows-1251 is the encoding such pages use.
 */
function decodeUndeclared(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return decodeAs('windows-1251', bytes);
  }
}

/** Decodes HTML/XML bytes: BOM > charset in Content-Type > <meta charset>/<meta http-equiv> or <?xml encoding> in the first 4 KB > utf-8.
 * Undeclared bytes that are not valid UTF-8 are decoded as windows-1251. Unknown labels fall back to utf-8. */
export function decodeHtml(bytes: Uint8Array | ArrayBuffer, contentType?: string | null): string {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // The BOM names the encoding the file was saved in, so nothing else can override it.
  const bom = bomEncoding(buffer);
  if (bom) return decodeAs(bom, buffer);
  // The HTTP header wins over the document: the server knows what it sent, and the HTML spec ranks it higher.
  const header = contentType ? CHARSET_PARAM.exec(contentType)?.[1] : undefined;
  if (header) return decodeAs(encodingForLabel(header), buffer);
  const declared = sniffDeclaredLabel(buffer);
  if (declared) return decodeAs(encodingForLabel(declared), buffer);
  return decodeUndeclared(buffer);
}
