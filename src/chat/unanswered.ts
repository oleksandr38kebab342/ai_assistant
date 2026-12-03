import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isInjection, namesOffTopicSubject } from './attitude.js';
import { isSmallTalk } from './smalltalk.js';
import { writeFileAtomicSync } from '../storage/atomic.js';

/**
 * A question the assistant could not answer, kept for the administrator. It is stored only when it
 * looks on-topic: the site pack may list its own topic keywords; without them any non-abusive,
 * non-injected question longer than a greeting is accepted. Off-topic, abusive, injected or empty
 * messages are answered (or refused) in the chat and never reach the admin queue.
 */
/**
 * Words the chat guard lets through but the administrator queue should not store. The shared off-topic
 * vocabulary (weather, politics, sport events, horoscopes, jokes) comes from attitude.ts, namesOffTopicSubject.
 * Two deliberate differences from the old substring list: «політика …» ("Політика конфіденційності") and a plain
 * «вибори» (student elections) are queued now, because they are site questions.
 */
const QUEUE_NOISE =
  /(олімпіад|кубок|президент|курс[аи]?\s+долара|біткоїн|війн|релігі|championship|olympic|bitcoin|election)/iu;
const PROFANITY =
  /(хуй|хуя|хулі|бляд|бля|пізд|довбойоб|мудак|нахуй|їб|єб|срат|дебіл|ідіот|дурень|fuck|shit|bitch|asshole|bastard|cunt)/iu;

/** True when an unanswered question is worth an administrator's attention. */
export function isStorableQuestion(question: string, topics: string[] = []): boolean {
  const text = question.trim().toLocaleLowerCase();
  if (text.length < 8 || text.length > 300) return false;
  if (isInjection(text) || isSmallTalk(text)) return false;
  if (namesOffTopicSubject(text) || QUEUE_NOISE.test(text) || PROFANITY.test(text)) return false;
  if (!topics.length) return true;
  return topics.some((topic) => topic.trim() && text.includes(topic.trim().toLocaleLowerCase()));
}

interface PendingQuestion {
  id: string;
  question: string;
  count: number;
  first_seen: string;
  last_seen: string;
}

/** One JSON file per question, keyed by a hash of the normalised text, so repeats only bump a counter. */
export class QuestionStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  add(question: string): PendingQuestion {
    const text = question.trim();
    const normalized = text.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…]+$/g, '');
    const id = `q-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
    const file = join(this.dir, `${id}.json`);
    const now = new Date().toISOString();
    const existing = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as PendingQuestion) : undefined;
    const record: PendingQuestion = {
      id,
      question: existing?.question ?? text,
      count: (existing?.count ?? 0) + 1,
      first_seen: existing?.first_seen ?? now,
      last_seen: now,
    };
    writeFileAtomicSync(file, JSON.stringify(record, null, 2));
    return record;
  }

  list(): PendingQuestion[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        try {
          return JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as PendingQuestion;
        } catch {
          return undefined;
        }
      })
      .filter((record): record is PendingQuestion => record !== undefined)
      .sort((a, b) => b.last_seen.localeCompare(a.last_seen));
  }

  get(id: string): PendingQuestion | undefined {
    if (!/^q-[a-f0-9]{16}$/.test(id)) return undefined;
    const file = join(this.dir, `${id}.json`);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as PendingQuestion;
    } catch {
      return undefined;
    }
  }

  remove(id: string): boolean {
    if (!/^q-[a-f0-9]{16}$/.test(id)) return false;
    const file = join(this.dir, `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }
}
