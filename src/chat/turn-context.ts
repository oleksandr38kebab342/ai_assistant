import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '../llm/types.js';
import type { LlmClient } from '../llm/types.js';
import { buildContext } from '../rag/context.js';
import { overviewQuestion, retrieveForTurn } from '../rag/turn.js';
import { turnRules, type TurnRules } from '../rag/turn-rules.js';
import type { RetrievedChunk, Retriever } from '../rag/retrieval.js';
import type { ConversationStore } from './history.js';
import { buildMessages, systemPrompt, userTurn } from './prompt.js';
import { languageName } from '../locale/index.js';
import { detectLanguage, type LanguagePolicy } from './language.js';
import { normalizeQuestion } from './normalize.js';
import { extractListItems, listContext, renderList, translateList, type ListItem } from './list-extract.js';
import { DEFAULT_LANGUAGE, getLocale } from '../locale/index.js';
import { scanUntrustedText } from '../security/content.js';
import type { ChatServiceOptions } from './service.js';
import type { SearchPlan } from './search-plan.js';

/** The ChatServiceOptions fields that shape what the model sees for a turn. */
type TurnContextOptions = Pick<
  ChatServiceOptions,
  'siteName' | 'tone' | 'locale' | 'maxWords' | 'extractLists' | 'maxContextTokens' | 'numCtx' | 'maxAnswerTokens' | 'contextChunks' | 'onSuspiciousChunk'
>;

// Chat template tokens per message and a safety margin for tokenizer differences.
const PER_MESSAGE_TOKENS = 8;
const MARGIN_TOKENS = 128;
// Below this, older history is dropped to leave room for the retrieved context.
const MIN_CONTEXT_TOKENS = 1500;

/** Word limit of an answer written from an extracted list (see extractLists). */
const LIST_MAX_WORDS = 350;

export interface PreparedTurn {
  conversationId: string;
  messages: ChatMessage[];
  used: RetrievedChunk[];
  /** The context block as sent to the model; the name guard checks the answer against it. */
  context: string;
  contextTokens: number;
  retrievalMs: number;
  rewriteMs: number;
  /** False when no word of the question is in the indexed data (see SearchPlanner.plan); such a question is never queued. */
  inData: boolean;
  /** Items copied out of the pages for a list question; when present, the answer is put together from them. */
  listItems: ListItem[];
  /** Detected language of the user's message; guards use it to avoid false positives. */
  language: string;
  /** Greeting or reaction: no retrieval, and never queued as unanswered. */
  smallTalk: boolean;
}

export class TurnContextBuilder {
  private readonly systemTokens: number;
  /** The routing rules of the site language: the index is written in it. */
  private readonly rules: TurnRules;

  constructor(
    private readonly retriever: Retriever,
    private readonly llm: LlmClient,
    private readonly history: ConversationStore,
    /** Counts tokens with the LLM tokenizer. */
    private readonly countTokens: (text: string) => number,
    private readonly policy: LanguagePolicy,
    private readonly options: TurnContextOptions,
  ) {
    this.systemTokens = countTokens(systemPrompt(options.siteName, options.tone, options.locale ?? DEFAULT_LANGUAGE, options.maxWords ?? 120)) + PER_MESSAGE_TOKENS;
    this.rules = turnRules(options.locale ?? DEFAULT_LANGUAGE);
  }

  /** Fits history and context into num_ctx; older history goes first when space is short. */
  private budget(previous: ChatMessage[], message: string): { history: ChatMessage[]; contextTokens: number } {
    const { numCtx, maxAnswerTokens, maxContextTokens } = this.options;
    const available =
      numCtx - maxAnswerTokens - MARGIN_TOKENS - this.systemTokens - this.countTokens(userTurn(message, '')) - PER_MESSAGE_TOKENS;
    const cost = (m: ChatMessage) => this.countTokens(m.content) + PER_MESSAGE_TOKENS;

    let history = previous;
    let historyTokens = history.reduce((sum, m) => sum + cost(m), 0);
    while (history.length && available - historyTokens < Math.min(maxContextTokens, MIN_CONTEXT_TOKENS)) {
      historyTokens -= cost(history[0]!) + (history[1] ? cost(history[1]) : 0);
      history = history.slice(2);
    }
    return { history, contextTokens: Math.max(0, Math.min(maxContextTokens, available - historyTokens)) };
  }

  async prepare(message: string, conversationId: string | undefined, search: SearchPlan, smallTalk: boolean, signal?: AbortSignal): Promise<PreparedTurn> {
    const id = conversationId ?? randomUUID();
    const previous = this.history.get(id);

    const lastQuestion = search.previous;
    // The model sees the visitor's normalized words; the search sees them in the site language.
    const question = normalizeQuestion(message, this.rules);
    const language = detectLanguage(message, this.policy);
    const started = performance.now();
    // A programme overview searches and extracts with one fixed wording, so every language lists the same.
    const listQuestion = overviewQuestion(search.question, question, this.rules);
    // Greetings and reactions get no context: otherwise the model tries to use whatever was found.
    const retrieved = smallTalk
      ? []
      : await retrieveForTurn(this.retriever, listQuestion ?? search.question, lastQuestion, this.options.contextChunks, question, this.rules);
    // Retrieval is a second trust boundary: a document may have been indexed before a scanner
    // existed, or a row may have changed. Drop chunks that try to instruct the model.
    const chunks = retrieved.filter((chunk) => {
      const scan = scanUntrustedText(chunk.text);
      if (!scan.suspicious) return true;
      this.options.onSuspiciousChunk?.(chunk, scan.reasons);
      return false;
    });
    const { history, contextTokens } = this.budget(previous, question);
    const built = buildContext(chunks, contextTokens, this.countTokens);
    const items = this.options.extractLists && listQuestion
      ? await extractListItems(this.llm, listQuestion, built.used, signal)
      : [];
    const context = items.length
      ? { text: listContext(items), used: built.used.filter((c) => items.some((i) => i.chunk.id === c.id)) }
      : { text: built.text, used: built.used };
    const retrievalMs = performance.now() - started;
    const maxWords = this.options.maxWords ?? 120;

    return {
      conversationId: id,
      messages: buildMessages(this.options.siteName, history, question, context.text, this.options.tone, {
        locale: this.options.locale ?? DEFAULT_LANGUAGE,
        // A complete list of a dozen programmes does not fit in the usual short answer.
        maxWords: items.length ? Math.max(maxWords, LIST_MAX_WORDS) : maxWords,
        language,
      }),
      used: context.used,
      context: context.text,
      contextTokens: items.length ? this.countTokens(context.text) : built.tokens,
      retrievalMs,
      rewriteMs: search.rewriteMs,
      inData: search.inData,
      listItems: items,
      language,
      smallTalk,
    };
  }
}

/** A list answer put together from the extracted items; the model only translates it when the visitor's language is not the site's. */
export async function composeListAnswer(llm: LlmClient, items: ListItem[], language: string, siteLanguage: string, signal?: AbortSignal): Promise<string> {
  let answer = renderList(items, getLocale(language).chat.listIntro);
  if (language !== siteLanguage) {
    const name = languageName(language) ?? new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? 'English';
    answer = await translateList(llm, answer, name, signal);
  }
  return answer;
}
