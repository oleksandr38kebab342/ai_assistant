import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * One installation serves one site. Everything that used to be hard-coded (name, language,
 * branding, tone, limits) lives here, so the same build can be pointed at any site.
 */
const siteConfigSchema = z.object({
  /** Bumped when the shape changes. Only 1 is accepted; there is no migration. */
  schemaVersion: z.literal(1).default(1),
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'id must be lowercase letters, digits and dashes'),
  name: z.string().trim().min(1).max(120),
  locale: z
    .string()
    .trim()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'locale must look like uk or uk-UA')
    .default('uk'),
  /**
   * Languages to prefer when a message fits several: they come right after the site language. The
   * assistant answers in the visitor's language either way (chat/language.ts, languagePolicy).
   */
  languages: z.array(z.string().trim().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)).default([]),
  domains: z.array(z.string().trim().min(1)).default([]),
  branding: z
    .object({
      title: z.string().trim().min(1).max(120).optional(),
      color: z
        .string()
        .trim()
        .regex(/^#[0-9a-fA-F]{6}$/, 'color must be #rrggbb')
        .default('#1f5fae'),
      logo: z.string().trim().max(500).optional(),
      position: z.enum(['left', 'right']).default('right'),
    })
    .default(() => ({ color: '#1f5fae', position: 'right' as const })),
  chat: z
    .object({
      tone: z.enum(['sharp', 'polite']).default('polite'),
      maxWords: z.number().int().min(20).max(500).default(120),
      /** Site keywords that mark a question as on topic: for the off-topic rule, requireTopic and the unanswered-question queue. */
      topics: z.array(z.string().trim().min(1)).default([]),
      /**
       * Manual allowlist: a question without one of `topics` is refused before the LLM. Off by default;
       * topicFromData does the same from the site's own data, with no list to maintain.
       */
      requireTopic: z.boolean().default(false),
      /**
       * What the site's own data decides about a question none of whose words (after the rewrite in
       * the site language) occurs anywhere in the index:
       * - "queue": the model still answers (a typo it reads past is not refused), but if it finds
       *   nothing the question is not put in the admin queue;
       * - "refuse": answered "nothing about this in the site's materials" without the model;
       * - "off": the data is not consulted.
       */
      topicFromData: z.enum(['queue', 'refuse', 'off']).default('queue'),
      /**
       * The model rewrites the search wording in the site language: always for a question in another
       * language, and once more for one whose words are not in the data (a typo). One short extra call.
       */
      rewriteQueries: z.boolean().default(true),
      /**
       * A list question ("which master's programmes") is answered in two steps: the model copies the
       * items out of each retrieved page, then answers from that complete list. Several short calls.
       */
      extractLists: z.boolean().default(true),
    })
    .default(() => ({ tone: 'polite' as const, maxWords: 120, topics: [], requireTopic: false, topicFromData: 'queue' as const, rewriteQueries: true, extractLists: true })),
  retrieval: z
    .object({
      topK: z.number().int().min(1).max(20).default(5),
      contextChunks: z.number().int().min(1).max(10).default(3),
      hybrid: z.boolean().default(true),
    })
    .default(() => ({ topK: 5, contextChunks: 3, hybrid: true })),
  widget: z
    .object({
      /**
       * Origins allowed to embed the widget. Set here they replace the env default; CORS_ORIGINS set
       * in the environment wins over this list. Empty with nothing set anywhere: the local
       * development origins (see src/config/resolve.ts resolveCors).
       */
      allowedOrigins: z.array(z.string().trim().min(1)).default([]),
    })
    .default(() => ({ allowedOrigins: [] })),
  limits: z
    .object({
      requestsPerMinute: z.number().int().min(1).max(600).default(20),
      maxMessageChars: z.number().int().min(50).max(10_000).default(1000),
    })
    .default(() => ({ requestsPerMinute: 20, maxMessageChars: 1000 })),
  pages: z
    .object({
      /** Full-page assistant at /asystent with the site's page texts; off for other sites. */
      assistant: z.boolean().default(false),
    })
    .default(() => ({ assistant: false })),
});

export type SiteConfig = z.infer<typeof siteConfigSchema>;

/** Parses an unknown object (env, JSON file, site pack) into a validated config. */
export function parseSiteConfig(raw: unknown): SiteConfig {
  const parsed = siteConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'site'}: ${i.message}`).join('; ');
    throw new Error(`Invalid site config: ${issues}`);
  }
  return parsed.data;
}

/** Reads and validates `site.config.json` (or any path pointed to by SITE_CONFIG). */
export function loadSiteConfig(file: string): SiteConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Cannot read site config "${file}": ${(e as Error).message}`);
  }
  return parseSiteConfig(raw);
}
