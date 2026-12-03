import { describe, expect, it } from 'vitest';
import { LlmError } from '../../src/llm/errors.js';
import { FallbackLlm, type FallbackLink } from '../../src/llm/fallback.js';
import type { LlmChainEvent } from '../../src/llm/events.js';
import type { ChatMessage, LlmClient, LlmHealth, LlmLoad, LlmStreamEvent } from '../../src/llm/types.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'питання' }];

/** What one call of a fake link does: answers, fails before any text, or sends some text and then fails. */
type Step =
  | { kind: 'answer'; text: string }
  | { kind: 'fail'; error: LlmError }
  | { kind: 'partial'; text: string; error: LlmError };

/** The steps a fake link plays, one per call; the last step repeats once they run out. */
function script(steps: Step[]): () => Step {
  let call = 0;
  return () => steps[Math.min(call++, steps.length - 1)]!;
}

const answer = (text: string): Step => ({ kind: 'answer', text });
const fail = (error: LlmError): Step => ({ kind: 'fail', error });
const unavailable = (message = 'backend down') => new LlmError(message, 'unavailable');
const busy = () => new LlmError('Too many answers are being generated at once', 'busy');

/** A backend that plays its script and counts its calls. */
class FakeLink implements LlmClient {
  readonly load: LlmLoad = { active: 0, waiting: 0 };
  calls = 0;

  constructor(
    readonly model: string,
    private readonly next: () => Step,
  ) {}

  async health(): Promise<LlmHealth> {
    return { ok: true, modelAvailable: true };
  }

  async *events(_messages: ChatMessage[]): AsyncGenerator<LlmStreamEvent> {
    this.calls++;
    const step = this.next();
    if (step.kind === 'fail') throw step.error;
    if (step.kind === 'partial') {
      yield { text: step.text, done: false };
      throw step.error;
    }
    yield { text: step.text, done: false };
    yield { text: '', done: true, promptTokens: 1, completionTokens: 2 };
  }
}

/** A chain from `[id, ...steps]` rows: the first row is the local model. The clock is set by the test. */
function build(plan: Array<[string, ...Step[]]>, primaryRetryMs = 60_000) {
  let clock = 0;
  const clients: Record<string, FakeLink> = {};
  const links: FallbackLink[] = plan.map(([id, ...steps]) => {
    const client = new FakeLink(`${id}-model`, script(steps));
    clients[id] = client;
    return { info: { id, name: id, model: client.model, cloud: id !== 'local' }, client };
  });
  const llm = new FallbackLlm(links, { primaryRetryMs, now: () => clock });
  const events: LlmChainEvent[] = [];
  llm.onEvent((event) => events.push(event));
  return {
    llm,
    clients,
    events,
    setNow(ms: number) {
      clock = ms;
    },
  };
}

/** Reads a whole answer the way ChatService does: the text of every event, in order. */
async function complete(llm: FallbackLlm): Promise<string> {
  let text = '';
  for await (const event of llm.events(MESSAGES)) text += event.text;
  return text;
}

/** Runs an answer that must fail and returns what it threw; the text sent before the failure is kept. */
async function failure(llm: FallbackLlm): Promise<{ error: unknown; text: string }> {
  let text = '';
  try {
    for await (const event of llm.events(MESSAGES)) text += event.text;
  } catch (error) {
    return { error, text };
  }
  throw new Error('the answer was expected to fail');
}

const kinds = (events: LlmChainEvent[]) => events.map((e) => e.type);

describe('FallbackLlm: order of the links', () => {
  it('answers from the local model when it works, and sends nothing to the cloud', async () => {
    const { llm, clients, events } = build([
      ['local', answer('локально')],
      ['gemini', answer('g')],
      ['deepseek', answer('d')],
    ]);

    expect(await complete(llm)).toBe('локально');
    expect(clients.gemini!.calls).toBe(0);
    expect(clients.deepseek!.calls).toBe(0);
    expect(events).toEqual([]);
    expect(llm.status().lastAnsweredBy).toBe('local');
    expect(llm.status().links[0]).toMatchObject({ id: 'local', state: 'ok' });
  });

  it('moves to Gemini when the local model fails before any text, and reports both events', async () => {
    const { llm, clients, events } = build([
      ['local', fail(unavailable('local is down'))],
      ['gemini', answer('g')],
      ['deepseek', answer('d')],
    ]);

    expect(await complete(llm)).toBe('g');
    expect(clients.local!.calls).toBe(1);
    expect(clients.gemini!.calls).toBe(1);
    expect(clients.deepseek!.calls).toBe(0);
    expect(kinds(events)).toEqual(['primary_failed', 'fallback_used']);
    expect(events[0]).toMatchObject({ type: 'primary_failed', link: { id: 'local' }, error: 'local is down' });
    expect(events[1]).toMatchObject({ type: 'fallback_used', link: { id: 'gemini', cloud: true } });
    expect(llm.status().lastAnsweredBy).toBe('gemini');
    expect(llm.status().links.map((l) => [l.id, l.state])).toEqual([
      ['local', 'down'],
      ['gemini', 'ok'],
      ['deepseek', 'unknown'],
    ]);
  });

  it('moves on to DeepSeek when Gemini fails too', async () => {
    const { llm, clients, events } = build([
      ['local', fail(unavailable())],
      ['gemini', fail(unavailable('gemini down'))],
      ['deepseek', answer('d')],
    ]);

    expect(await complete(llm)).toBe('d');
    expect(clients.deepseek!.calls).toBe(1);
    expect(kinds(events)).toEqual(['primary_failed', 'fallback_failed', 'fallback_used']);
    expect(events[1]).toMatchObject({ type: 'fallback_failed', link: { id: 'gemini' }, error: 'gemini down' });
  });

  it('treats a timeout before text like an unavailable model', async () => {
    const { llm, events } = build([
      ['local', fail(new LlmError('LLM did not answer within 1 ms', 'timeout'))],
      ['gemini', answer('g')],
    ]);

    expect(await complete(llm)).toBe('g');
    expect(kinds(events)).toEqual(['primary_failed', 'fallback_used']);
  });

  it('a busy local queue moves on without marking the local model down or emitting primary_failed', async () => {
    const { llm, clients, events } = build([
      ['local', fail(busy()), answer('локально')],
      ['gemini', answer('g')],
    ]);

    expect(await complete(llm)).toBe('g');
    expect(kinds(events)).toEqual(['fallback_used']);
    expect(llm.status().links[0]!.state).toBe('unknown');

    // The next request tries the local model first again, because it was never marked down.
    expect(await complete(llm)).toBe('локально');
    expect(clients.local!.calls).toBe(2);
  });
});

describe('FallbackLlm: failures that do not move on', () => {
  it('rethrows an aborted answer at once: no other link is called and no event is sent', async () => {
    const { llm, clients, events } = build([
      ['local', fail(new LlmError('Request aborted by client', 'aborted'))],
      ['gemini', answer('g')],
    ]);

    const { error } = await failure(llm);
    expect(error).toMatchObject({ kind: 'aborted' });
    expect(clients.gemini!.calls).toBe(0);
    expect(events).toEqual([]);
  });

  it('rethrows an error after text was sent: the answer is never finished by another model', async () => {
    const { llm, clients, events } = build([
      ['local', { kind: 'partial', text: 'Частина', error: unavailable('cut off') }],
      ['gemini', answer('g')],
    ]);

    const { error, text } = await failure(llm);
    expect(error).toMatchObject({ message: 'cut off', kind: 'unavailable' });
    expect(text).toBe('Частина');
    expect(clients.gemini!.calls).toBe(0);
    expect(events).toEqual([]);
  });

  it('rethrows an error after text from a cloud link as well, without calling the next link', async () => {
    const { llm, clients, events } = build([
      ['local', fail(unavailable())],
      ['gemini', { kind: 'partial', text: 'Ч', error: unavailable('gemini cut off') }],
      ['deepseek', answer('d')],
    ]);

    const { error, text } = await failure(llm);
    expect(error).toMatchObject({ message: 'gemini cut off' });
    expect(text).toBe('Ч');
    expect(clients.deepseek!.calls).toBe(0);
    expect(kinds(events)).toEqual(['primary_failed']);
  });

  it('a busy local model with no other link is rethrown as busy, with no event: a full queue is load, not an outage', async () => {
    const { llm, events } = build([['local', fail(busy())]]);

    const { error } = await failure(llm);
    expect(error).toMatchObject({ kind: 'busy' });
    expect(kinds(events)).toEqual([]);
  });

  it('a busy cloud link is not reported as failed nor marked down; all_failed still comes when another link really failed', async () => {
    const { llm, events } = build([
      ['local', fail(unavailable())],
      ['gemini', fail(busy())],
    ]);

    const { error } = await failure(llm);
    expect(error).toMatchObject({ kind: 'busy' });
    expect(kinds(events)).toEqual(['primary_failed', 'all_failed']);
    expect(llm.status().links[1]!.state).not.toBe('down');
  });
});

describe('FallbackLlm: review fixes', () => {
  it('a single local link that fails emits all_failed alone, never primary_failed (there is no fallback to take over)', async () => {
    const { llm, events } = build([['local', fail(unavailable())]]);
    await failure(llm);
    expect(kinds(events)).toEqual(['all_failed']);
  });

  it('all_failed lists only real failures, not a busy queue', async () => {
    const { llm, events } = build([
      ['local', fail(busy())],
      ['gemini', fail(unavailable('gemini down'))],
    ]);
    await failure(llm);
    const all = events.find((e) => e.type === 'all_failed');
    expect(all && all.type === 'all_failed' ? all.errors.map((e) => e.link.id) : []).toEqual(['gemini']);
  });

  it('rethrows an error that is not an LlmError as it is (a bug, not an outage) and never tries the cloud', async () => {
    const bug = new TypeError('boom');
    const { llm, clients, events } = build([
      ['local', { kind: 'fail', error: bug as unknown as LlmError }],
      ['gemini', answer('g')],
    ]);
    const { error } = await failure(llm);
    expect(error).toBe(bug);
    expect(clients.gemini!.calls).toBe(0);
    expect(events).toEqual([]);
  });
});

describe('FallbackLlm: cooldown of the local model', () => {
  it('skips the local model during the cooldown, then tries it again and reports primary_recovered once', async () => {
    const { llm, clients, events, setNow } = build(
      [
        ['local', fail(unavailable()), answer('локально')],
        ['gemini', answer('g')],
      ],
      1000,
    );

    setNow(0);
    expect(await complete(llm)).toBe('g');
    expect(clients.local!.calls).toBe(1);

    setNow(500);
    expect(llm.status().links[0]!.state).toBe('down');
    expect(await complete(llm)).toBe('g');
    expect(clients.local!.calls).toBe(1);

    setNow(1000);
    expect(await complete(llm)).toBe('локально');
    expect(clients.local!.calls).toBe(2);
    expect(kinds(events)).toEqual(['primary_failed', 'fallback_used', 'fallback_used', 'primary_recovered']);
    expect(llm.status().links[0]!.state).toBe('ok');
    expect(llm.status().lastAnsweredBy).toBe('local');

    // A later primary answer is not a recovery again.
    expect(await complete(llm)).toBe('локально');
    expect(kinds(events)).toHaveLength(4);
  });

  it('a retry that fails again emits primary_failed again and starts a new cooldown', async () => {
    const { llm, clients, events, setNow } = build(
      [
        ['local', fail(unavailable()), fail(unavailable())],
        ['gemini', answer('g')],
      ],
      1000,
    );

    setNow(0);
    await complete(llm);
    setNow(1000);
    await complete(llm);
    expect(clients.local!.calls).toBe(2);
    expect(kinds(events).filter((t) => t === 'primary_failed')).toHaveLength(2);

    setNow(1500);
    await complete(llm);
    expect(clients.local!.calls).toBe(2);
  });

  it('a single local link is always tried, even right after it failed', async () => {
    const { llm, clients } = build([['local', fail(unavailable()), answer('локально')]], 60_000);

    await expect(failure(llm)).resolves.toMatchObject({ error: { kind: 'unavailable' } });
    expect(await complete(llm)).toBe('локально');
    expect(clients.local!.calls).toBe(2);
  });

  it('a cooldown of 0 retries the local model at once', async () => {
    const { llm, clients } = build(
      [
        ['local', fail(unavailable()), answer('локально')],
        ['gemini', answer('g')],
      ],
      0,
    );

    expect(await complete(llm)).toBe('g');
    expect(await complete(llm)).toBe('локально');
    expect(clients.local!.calls).toBe(2);
  });
});

describe('FallbackLlm: when every link fails', () => {
  it('emits all_failed with every link error and throws the last LlmError', async () => {
    const { llm, events } = build([
      ['local', fail(unavailable('local down'))],
      ['gemini', fail(unavailable('gemini down'))],
      ['deepseek', fail(new LlmError('deepseek slow', 'timeout'))],
    ]);

    const { error } = await failure(llm);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ kind: 'timeout', message: 'deepseek slow' });
    expect(kinds(events)).toEqual(['primary_failed', 'fallback_failed', 'fallback_failed', 'all_failed']);
    const allFailed = events.at(-1);
    expect(allFailed).toMatchObject({ type: 'all_failed' });
    expect(allFailed?.type === 'all_failed' ? allFailed.errors.map((e) => [e.link.id, e.error]) : []).toEqual([
      ['local', 'local down'],
      ['gemini', 'gemini down'],
      ['deepseek', 'deepseek slow'],
    ]);
  });

  it('during the local cooldown the cloud is still tried, and a cloud link has no cooldown', async () => {
    const { llm, clients } = build([
      ['local', fail(unavailable())],
      ['gemini', fail(unavailable()), answer('g')],
    ]);

    await expect(failure(llm)).resolves.toMatchObject({ error: { kind: 'unavailable' } });
    expect(await complete(llm)).toBe('g');
    expect(clients.local!.calls).toBe(1);
    expect(clients.gemini!.calls).toBe(2);
  });
});

describe('FallbackLlm: events, status and listeners', () => {
  it('cuts error texts to 300 characters in the events and in the status', async () => {
    const long = 'x'.repeat(500);
    const { llm, events } = build([
      ['local', fail(unavailable(long))],
      ['gemini', answer('g')],
    ]);

    await complete(llm);
    const primaryFailed = events[0];
    expect(primaryFailed?.type === 'primary_failed' ? primaryFailed.error.length : 0).toBe(300);
    expect(llm.status().links[0]!.lastError).toHaveLength(300);
  });

  it('a throwing listener does not break the answer or the listeners after it', async () => {
    const { llm } = build([
      ['local', fail(unavailable())],
      ['gemini', answer('g')],
    ]);
    const seen: string[] = [];
    llm.onEvent(() => {
      throw new Error('listener broke');
    });
    llm.onEvent((event) => seen.push(event.type));

    expect(await complete(llm)).toBe('g');
    expect(seen).toEqual(['primary_failed', 'fallback_used']);
  });

  it('the function returned by onEvent unsubscribes the listener', async () => {
    const { llm } = build([
      ['local', fail(unavailable())],
      ['gemini', answer('g')],
    ]);
    const seen: string[] = [];
    const unsubscribe = llm.onEvent((event) => seen.push(event.type));
    unsubscribe();

    expect(await complete(llm)).toBe('g');
    expect(seen).toEqual([]);
  });

  it('model, health and load come from the local link', async () => {
    const { llm } = build([
      ['local', answer('локально')],
      ['gemini', answer('g')],
    ]);

    expect(llm.model).toBe('local-model');
    expect(llm.load).toEqual({ active: 0, waiting: 0 });
    expect(await llm.health()).toEqual({ ok: true, modelAvailable: true });
  });

  it('status reports every link and no answerer before the first answer', () => {
    const { llm } = build([
      ['local', answer('локально')],
      ['gemini', answer('g')],
    ]);

    expect(llm.status()).toMatchObject({ lastAnsweredBy: null });
    expect(llm.status().links.map((l) => l.id)).toEqual(['local', 'gemini']);
  });

  it('refuses an empty chain', () => {
    expect(() => new FallbackLlm([], { primaryRetryMs: 0 })).toThrow(/local link/);
  });
});
