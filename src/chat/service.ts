import { randomUUID } from 'node:crypto';
import type { LlmClient } from '../llm/types.js';
import type { RetrievedChunk, Retriever } from '../rag/retrieval.js';
import type { ChatResponse } from './dto.js';
import type { ConversationStore } from './history.js';
import { hasNoAnswerMarker, isNoAnswer, type Tone } from './prompt.js';
import { detectLanguage, languagePolicy, type LanguagePolicy } from './language.js';
import { DEFAULT_LANGUAGE, getLocale, hasLocale } from '../locale/index.js';
import { isSmallTalk } from './smalltalk.js';
import { sourcesFor } from './sources.js';
import { SearchPlanner } from './search-plan.js';
import { TurnContextBuilder, composeListAnswer, type PreparedTurn } from './turn-context.js';
import { checkInput, refusalText, runGuards, type RefusalReason } from './answer-guards.js';
import { replyVariant } from './attitude.js';

/** Sources listed under one answer. */
const MAX_SOURCES = 3;

export interface ChatServiceOptions {
  siteName: string;
  /** The sharp persona's voice, or the neutral polite voice. */
  tone?: Tone;
  /** Site default language, used when the query is too short to detect one. */
  locale?: string;
  /** Other languages the assistant may answer in, besides the site language. Empty means the site language plus English. */
  languages?: string[];
  /** Maximum words in a generated answer. */
  maxWords?: number;
  /** Optional site keywords for the unanswered-question queue. */
  topics?: string[];
  /** When true, a question without a site keyword is refused before the LLM. */
  requireTopic?: boolean;
  /** When true, a question none of whose words (in the site language) is in the indexed data is answered without the LLM. */
  topicFromData?: 'queue' | 'refuse' | 'off';
  /**
   * When true, the search wording is rewritten in the site language by the model: always for a
   * question in another language, and as a second try for one whose words are not in the data (a typo).
   */
  rewriteQueries?: boolean;
  /**
   * When true, a list question ("Які магістерські програми є?") is answered in two steps: the model
   * copies the items out of each retrieved chunk, then writes the answer from that complete list.
   */
  extractLists?: boolean;
  /** Upper limit for the context block, in LLM tokens. */
  maxContextTokens: number;
  /** LLM context window (num_ctx) and the tokens reserved for the answer. */
  numCtx: number;
  maxAnswerTokens: number;
  /** Chunks that reach the context; fewer is better for a small model (see retrieveForTurn). */
  contextChunks?: number;
  /**
   * What to do when the answer names a person who is absent from the retrieved material:
   * "off" trusts the model, "warn" only logs, "refuse" replaces the answer.
   */
  nameGuard?: 'off' | 'warn' | 'refuse';
  /** Called when the guard fires, for logging. */
  onUnsupportedNames?: (names: string[], question: string, refused: boolean) => void;
  /**
   * Called when the answer has a number, e-mail or host that the material does not contain. This
   * check follows `nameGuard`: an invented phone number is the same failure as an invented name.
   */
  onUnsupportedFacts?: (facts: string[], question: string, refused: boolean) => void;
  /**
   * Called when the assistant has no answer. Return true if the question was queued for an admin,
   * so the visitor is told that a human will look at it.
   */
  onUnanswered?: (question: string, language: string) => boolean;
  /** Called when a retrieved chunk is dropped because it contains injection-like content. */
  onSuspiciousChunk?: (chunk: RetrievedChunk, reasons: string[]) => void;
  /**
   * Replace three kinds of bad model output with the fixed replies: prompt-injection and
   * jailbreak attempts (before the model is called), reciting the system rules, and answers to
   * off-topic questions from the model's own knowledge.
   */
  injectionGuard?: boolean;
}

export interface ChatTimings {
  /** The model rewriting the search wording (translation, typos); 0 when it was not asked. */
  rewriteMs: number;
  retrievalMs: number;
  llmMs: number;
  totalMs: number;
  chunks: number;
  contextTokens: number;
  promptTokens: number;
  completionTokens: number;
}

type ChatStreamEvent =
  | { type: 'start'; conversationId: string }
  | { type: 'token'; text: string }
  | { type: 'done'; response: ChatResponse; timings: ChatTimings };

/**
 * Splits a finished answer into SSE token-sized pieces without changing a byte, so the joined
 * tokens are exactly the guarded answer. Cuts at a space when one is near, to keep words whole.
 */
function chunkAnswer(text: string): string[] {
  const size = 48;
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf(' ', size);
    if (cut < Math.floor(size / 2)) cut = size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class ChatService {
  /** Languages the detector may return, built once from the site locale and the extra languages. */
  private readonly policy: LanguagePolicy;
  private readonly planner: SearchPlanner;
  private readonly context: TurnContextBuilder;

  constructor(
    retriever: Retriever,
    private readonly llm: LlmClient,
    private readonly history: ConversationStore,
    /** Counts tokens with the LLM tokenizer. */
    countTokens: (text: string) => number,
    private readonly options: ChatServiceOptions,
  ) {
    this.policy = languagePolicy(options.locale ?? DEFAULT_LANGUAGE, options.languages ?? []);
    this.planner = new SearchPlanner(retriever, llm, history, this.policy, options);
    this.context = new TurnContextBuilder(retriever, llm, history, countTokens, this.policy, options);
  }

  private finish(turn: PreparedTurn, message: string, raw: string): ChatResponse {
    const nameGuard = this.options.nameGuard ?? 'warn';
    const verdict = runGuards(
      raw,
      {
        question: message,
        language: turn.language,
        context: turn.context,
        siteName: this.options.siteName,
        smallTalk: turn.smallTalk,
        injectionGuard: !!this.options.injectionGuard,
        nameGuard,
      },
      this.options.tone,
    );
    const refuseMode = nameGuard === 'refuse';
    if (verdict.findings?.names.length) this.options.onUnsupportedNames?.(verdict.findings.names, message, refuseMode);
    if (verdict.findings?.facts.length) this.options.onUnsupportedFacts?.(verdict.findings.facts, message, refuseMode);

    const blocked = verdict.refused === 'blocked';
    // A response with no retrieved chunks is a no-answer even in a language whose refusal patterns
    // we do not know; greetings are already excluded from retrieval and must not be queued.
    const unanswered = !blocked && (hasNoAnswerMarker(raw) || isNoAnswer(verdict.answer) || (turn.used.length === 0 && !turn.smallTalk));
    // The question is queued either way; the note is added only in a language that has it, so a French
    // answer does not end in an English sentence.
    // A question the site's data knows no word of is off topic: the model was asked anyway, in case it
    // read past a typo, but an admin has nothing to add to the site for it.
    let shown = verdict.answer;
    if (unanswered && turn.inData && this.options.onUnanswered?.(message, turn.language) && hasLocale(turn.language)) {
      shown += getLocale(turn.language).chat.queuedForAdmin;
    }

    // History keeps what the visitor asked and what the model said, never a text a guard put in place:
    // a refused turn is not kept at all, and the queue note is not kept, so the model never learns to
    // promise a human follow-up.
    if (!verdict.refused) {
      this.history.append(turn.conversationId, { role: 'user', content: message }, { role: 'assistant', content: verdict.answer });
    }
    return {
      answer: shown,
      conversation_id: turn.conversationId,
      // A reply a guard put in place is not based on the material, whatever words it shares with it.
      sources: unanswered || verdict.refused ? [] : sourcesFor(turn.used, verdict.answer, MAX_SOURCES, this.policy, turn.language),
    };
  }

  async answer(message: string, conversationId?: string, signal?: AbortSignal): Promise<{ response: ChatResponse; timings: ChatTimings }> {
    let final: { response: ChatResponse; timings: ChatTimings } | undefined;
    for await (const event of this.stream(message, conversationId, signal)) {
      if (event.type === 'done') final = { response: event.response, timings: event.timings };
    }
    return final!;
  }

  /**
   * Same events as a normal turn, but the text is fixed and no tokens were generated. A refused turn
   * is not kept in the history (see finish).
   */
  private async *refusal(
    reason: RefusalReason,
    message: string,
    conversationId: string | undefined,
    started: number,
    language: string,
    signal?: AbortSignal,
    rewriteMs = 0,
  ): AsyncGenerator<ChatStreamEvent> {
    signal?.throwIfAborted();
    const id = conversationId ?? randomUUID();
    const reply = refusalText(reason, this.options.tone, language, replyVariant(message));
    const now = performance.now();
    yield { type: 'start', conversationId: id };
    yield { type: 'token', text: reply };
    yield {
      type: 'done',
      response: { answer: reply, conversation_id: id, sources: [] },
      timings: {
        rewriteMs,
        retrievalMs: 0,
        llmMs: 0,
        totalMs: now - started,
        chunks: 0,
        contextTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
      },
    };
  }

  async *stream(message: string, conversationId?: string, signal?: AbortSignal): AsyncGenerator<ChatStreamEvent> {
    const started = performance.now();
    const language = detectLanguage(message, this.policy);
    const smallTalk = isSmallTalk(message);

    // Refusals before retrieval: an attack, an off-topic question, or a message without a site topic.
    const reason = checkInput(message, {
      language,
      siteLanguage: this.policy.default,
      smallTalk,
      topics: this.options.topics ?? [],
      injectionGuard: !!this.options.injectionGuard,
      requireTopic: !!this.options.requireTopic,
    });
    if (reason) {
      yield* this.refusal(reason, message, conversationId, started, language, signal);
      return;
    }
    const search = await this.planner.plan(message, conversationId, language, smallTalk, signal);
    if (this.options.injectionGuard && this.options.topicFromData === 'refuse' && !search.inData) {
      yield* this.refusal('not-in-data', message, conversationId, started, language, signal, search.rewriteMs);
      return;
    }

    const turn = await this.context.prepare(message, conversationId, search, smallTalk, signal);
    this.planner.remember(turn.conversationId, search.question);
    yield { type: 'start', conversationId: turn.conversationId };

    const llmStarted = performance.now();
    let answer = '';
    let promptTokens = 0;
    let completionTokens = 0;
    if (turn.listItems.length) {
      answer = await composeListAnswer(this.llm, turn.listItems, turn.language, this.policy.default, signal);
    }
    for await (const event of turn.listItems.length ? [] : this.llm.events(turn.messages, signal)) {
      // Buffer the whole generation: every guard in finish() (links, rule talk, off-topic facts,
      // unsupported names) needs the complete text, and streaming the raw chunks would hand the
      // visitor exactly the text those guards are meant to suppress.
      if (event.text) answer += event.text;
      if (event.done) {
        promptTokens = event.promptTokens;
        completionTokens = event.completionTokens;
      }
    }
    const now = performance.now();
    const response = this.finish(turn, message, answer);
    // The SSE contract still holds: the visitor receives the guarded answer in readable chunks,
    // just after generation instead of during it.
    for (const text of chunkAnswer(response.answer)) yield { type: 'token', text };
    yield {
      type: 'done',
      response,
      timings: {
        rewriteMs: turn.rewriteMs,
        retrievalMs: turn.retrievalMs,
        llmMs: now - llmStarted,
        totalMs: now - started,
        chunks: turn.used.length,
        contextTokens: turn.contextTokens,
        promptTokens,
        completionTokens,
      },
    };
  }
}
