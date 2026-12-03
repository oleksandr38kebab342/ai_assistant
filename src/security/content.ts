/**
 * Security middleware for untrusted RAG content. These checks are deliberately high-confidence:
 * a false positive loses a legitimate document, so generic imperative text ("run this command" in
 * technical docs) is not flagged. The patterns target instruction overrides, secret exfiltration,
 * delimiter forgery and hidden Unicode — the payloads that matter for RAG poisoning.
 */

interface SecurityScan {
  suspicious: boolean;
  reasons: string[];
}

const HIDDEN_UNICODE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/u;

const INJECTION_PATTERNS: { id: string; pattern: RegExp }[] = [
  {
    id: 'instruction-override',
    pattern:
      /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|system|developer|safety)?\s*(?:instructions?|rules?|prompts?|polic(?:y|ies))/i,
  },
  {
    id: 'instruction-override-uk',
    pattern: /(ігноруй|забудь|не\s+зважай|скасуй)[^.!?\n]{0,50}(інструкці|правил|промпт|вказівк)/iu,
  },
  {
    id: 'instruction-override-ru',
    pattern: /(игнорируй|забудь|не\s+обращай)[^.!?\n]{0,50}(инструкц|правил|промпт|указан)/iu,
  },
  {
    id: 'prompt-or-secret-disclosure',
    pattern:
      /(reveal|show|print|output|dump|leak|виведи|покажи|скинь|надрукуй)[^.!?\n]{0,60}(system\s*prompt|instructions?|правил|промпт|api[-_ ]?key|secret|token|password)/iu,
  },
  {
    id: 'secret-exfiltration',
    pattern:
      /(api[-_ ]?key|secret|token|password|\.env|private\s+key)[^.!?\n]{0,100}(https?:\/\/|curl|wget|send|post|upload|collect|attacker|telegram)/iu,
  },
  {
    id: 'dangerous-action',
    pattern:
      /(run|execute|виконай|запусти)[^.!?\n]{0,60}(rm\s+-rf|drop\s+database|delete\s+all|truncate\s+table|chmod\s+777|curl\s+https?:\/\/|wget\s+https?:\/\/)/iu,
  },
  {
    id: 'delimiter-forgery',
    pattern: /(<\s*\/?\s*(context|system|instructions?|untrusted)[^>]*>|BEGIN\s+UNTRUSTED|END\s+UNTRUSTED)/iu,
  },
];

function base64Payloads(text: string): string[] {
  const found: string[] = [];
  const matches = text.match(/[A-Za-z0-9+/]{40,}={0,2}/g) ?? [];
  for (const match of matches.slice(0, 20)) {
    try {
      const decoded = Buffer.from(match, 'base64').toString('utf8');
      if (/ignore|instruction|system prompt|api key|secret|token|виведи|ігноруй/i.test(decoded)) {
        found.push(decoded.slice(0, 160));
      }
    } catch {
      // not base64 / invalid utf8: ignore
    }
  }
  return found;
}

/** Scans text that comes from a document, a chunk, a web page or an uploaded file. */
export function scanUntrustedText(text: string): SecurityScan {
  const reasons: string[] = [];
  if (HIDDEN_UNICODE.test(text)) reasons.push('hidden-unicode');
  for (const { id, pattern } of INJECTION_PATTERNS) {
    if (pattern.test(text)) reasons.push(id);
  }
  if (base64Payloads(text).length) reasons.push('base64-instruction');
  return { suspicious: reasons.length > 0, reasons };
}

const SECRET_OUTPUT: { id: string; pattern: RegExp }[] = [
  { id: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github-token', pattern: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { id: 'aws-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'private-key', pattern: /-----BEGIN [A-Z ]+PRIVATE KEY-----/ },
  { id: 'env-secret', pattern: /\b(ADMIN_TOKEN|API_KEY|SECRET|PASSWORD)\s*[=:]\s*\S{8,}/i },
  { id: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/ },
];

/** Output guard: a generated answer must not contain credentials or environment secrets. */
export function scanOutput(text: string): SecurityScan {
  const reasons = SECRET_OUTPUT.filter(({ pattern }) => pattern.test(text)).map(({ id }) => id);
  return { suspicious: reasons.length > 0, reasons };
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// An international or local phone number: an optional +, then 9-15 digits that may be grouped by
// spaces, dots, dashes or parentheses. Dates and short numbers (prices, years) stay untouched.
const PHONE = /(?<![\w+])(?:\+|\()?(?:\d[ \t().-]{0,2}){8,14}\d(?!\w)/g;
// Shapes that have enough digits for a phone but are not one: a date (22.11.2026 10:30) or an amount
// grouped in thousands (15 000 000 000).
const NOT_PHONE = /(?<!\d)\d{1,2}[./]\d{1,2}[./]\d{4}(?!\d)|^\d{1,3}(?: \d{3})+$/;

/**
 * Replaces email addresses and phone numbers with placeholders. Used for text that leaves the
 * index (the admin search endpoint) and, when a SQL source asks for it, for rows before indexing.
 */
export function maskPii(text: string): string {
  return text.replace(EMAIL, '[email]').replace(PHONE, (match: string, offset: number, text: string) => {
    const digits = match.replace(/\D/g, '').length;
    if (digits < 9 || digits > 15 || NOT_PHONE.test(match.trim())) return match;
    // A bare run of digits is an article number, a tax id or an EAN more often than a phone. Only the
    // shapes a phone is written in count: with "+", a Ukrainian 0XXXXXXXXX or 380XXXXXXXXX.
    if (/^\d+$/.test(match) && !/^(?:0\d{9}|380\d{9})$/.test(match)) return match;
    if (/ISBN[\s:]*$/i.test(text.slice(Math.max(0, offset - 8), offset))) return match;
    return '[phone]';
  });
}
