import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { writeFileAtomicSync } from '../storage/atomic.js';
import {
  ALERT_KINDS,
  maskToken,
  type AlertDestination,
  type AlertKind,
  type AlertSettings,
  type PublicAlertDestination,
} from './types.js';

/** Most Telegram destinations the store keeps. */
export const MAX_DESTINATIONS = 10;

/** Thrown by `add` when the store already holds MAX_DESTINATIONS destinations. */
export class AlertLimitError extends Error {
  constructor() {
    super(`at most ${MAX_DESTINATIONS} alert destinations`);
    this.name = 'AlertLimitError';
  }
}

export interface NewDestination {
  name: string;
  token: string;
  chatId: string;
  /** Default: true. */
  enabled?: boolean;
  kinds: readonly AlertKind[];
}

/** Fields to change. An omitted or empty `token` keeps the stored one. */
export interface DestinationPatch {
  name?: string;
  token?: string;
  chatId?: string;
  enabled?: boolean;
  kinds?: readonly AlertKind[];
}

const storedSchema = z.object({
  destinations: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      token: z.string(),
      chatId: z.string(),
      enabled: z.boolean(),
      kinds: z.array(z.enum(ALERT_KINDS)),
    }),
  ),
});

/** The kinds in the canonical order of ALERT_KINDS, without duplicates or unknown values. */
function normalizeKinds(kinds: readonly AlertKind[]): AlertKind[] {
  return ALERT_KINDS.filter((kind) => kinds.includes(kind));
}

function copyDestination(destination: AlertDestination): AlertDestination {
  return { ...destination, kinds: [...destination.kinds] };
}

/** The destination as the admin API returns it: the token is replaced by its mask. */
export function publicDestination(destination: AlertDestination): PublicAlertDestination {
  return {
    id: destination.id,
    name: destination.name,
    chatId: destination.chatId,
    enabled: destination.enabled,
    kinds: [...destination.kinds],
    tokenMasked: maskToken(destination.token),
  };
}

/** A write to a store whose file could not be read at startup. */
export class AlertFileError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'AlertFileError';
  }
}

/**
 * The Telegram destinations, kept in one JSON file (AUTH_DIR/alerts.json) with the bot tokens in it.
 * The file is read once, on construction; every change is written before it is applied in memory.
 */
export class AlertStore {
  private destinations: AlertDestination[];
  /**
   * Set when the file exists but cannot be read. The store is then empty and refuses every write, so the
   * tokens in the broken file are never overwritten; the server keeps running without alerts.
   */
  readonly loadError: string | undefined;

  constructor(private readonly file: string) {
    try {
      this.destinations = AlertStore.load(file);
    } catch (e) {
      this.destinations = [];
      this.loadError = (e as Error).message;
    }
  }

  /** Copies: a caller that changes one cannot change the store. */
  list(): AlertDestination[] {
    return this.destinations.map(copyDestination);
  }

  get(id: string): AlertDestination | undefined {
    const found = this.destinations.find((destination) => destination.id === id);
    return found ? copyDestination(found) : undefined;
  }

  add(input: NewDestination): AlertDestination {
    if (this.destinations.length >= MAX_DESTINATIONS) throw new AlertLimitError();
    const destination: AlertDestination = {
      id: this.newId(),
      name: input.name,
      token: input.token,
      chatId: input.chatId,
      enabled: input.enabled ?? true,
      kinds: normalizeKinds(input.kinds),
    };
    this.save([...this.destinations, destination]);
    this.destinations = [...this.destinations, destination];
    return copyDestination(destination);
  }

  /** Undefined when no destination has this id. */
  update(id: string, patch: DestinationPatch): AlertDestination | undefined {
    const index = this.destinations.findIndex((destination) => destination.id === id);
    if (index < 0) return undefined;
    const current = this.destinations[index]!;
    const updated: AlertDestination = {
      ...current,
      name: patch.name ?? current.name,
      token: patch.token ? patch.token : current.token,
      chatId: patch.chatId ?? current.chatId,
      enabled: patch.enabled ?? current.enabled,
      kinds: patch.kinds ? normalizeKinds(patch.kinds) : current.kinds,
    };
    const next = this.destinations.map((destination, i) => (i === index ? updated : destination));
    this.save(next);
    this.destinations = next;
    return copyDestination(updated);
  }

  /** False when no destination has this id. */
  remove(id: string): boolean {
    if (!this.destinations.some((destination) => destination.id === id)) return false;
    const next = this.destinations.filter((destination) => destination.id !== id);
    this.save(next);
    this.destinations = next;
    return true;
  }

  private newId(): string {
    let id: string;
    do {
      id = randomBytes(8).toString('hex');
    } while (this.destinations.some((destination) => destination.id === id));
    return id;
  }

  private save(destinations: AlertDestination[]): void {
    if (this.loadError) throw new AlertFileError(this.loadError);
    const settings: AlertSettings = { destinations };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileAtomicSync(this.file, JSON.stringify(settings, null, 2), { mode: 0o600 });
  }

  /**
   * A missing file is an empty store. A file that cannot be parsed is an error, not an empty store: the
   * next save would overwrite the tokens in it. The error names the file, never its contents.
   */
  private static load(file: string): AlertDestination[] {
    if (!existsSync(file)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`Alerts file cannot be read: ${file}`);
    }
    const result = storedSchema.safeParse(parsed);
    if (!result.success) throw new Error(`Alerts file has an invalid format: ${file}`);
    return result.data.destinations.map((destination) => ({ ...destination, kinds: normalizeKinds(destination.kinds) }));
  }
}
