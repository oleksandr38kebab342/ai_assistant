import type { LlmClient } from '../llm/types.js';
import { turnQueries } from '../rag/queries.js';
import type { Retriever } from '../rag/retrieval.js';
import { turnRules, type TurnRules } from '../rag/turn-rules.js';
import { hasSiteTopic } from './attitude.js';
import type { ConversationStore } from './history.js';
import { languageName } from '../locale/index.js';
import type { LanguagePolicy } from './language.js';
import { normalizeQuestion } from './normalize.js';
import { rewriteForSearch } from './rewrite.js';

/** How a turn searches: see SearchPlanner.plan. */
export interface SearchPlan {
  /** The wording retrieval uses: the visitor's, or its rewrite in the site language. */
  question: string;
  /** The search wording of the question this one continues, if any. */
  previous: string | undefined;
  /** False when no word of the question (after a rewrite) is in the indexed data. */
  inData: boolean;
  rewriteMs: number;
}

/** The site settings that shape how a turn searches; ChatServiceOptions satisfies this structurally. */
interface SearchPlanOptions {
  /** Optional site keywords for the unanswered-question queue. */
  topics?: string[];
  /** When true, a question none of whose words (in the site language) is in the indexed data is answered without the LLM. */
  topicFromData?: 'queue' | 'refuse' | 'off';
  /**
   * When true, the search wording is rewritten in the site language by the model: always for a
   * question in another language, and as a second try for one whose words are not in the data (a typo).
   */
  rewriteQueries?: boolean;
}

const MAX_REMEMBERED_SEARCHES = 5000;

export class SearchPlanner {
  /** The search wording of each conversation's last question, so a follow-up continues it in the site language. */
  private readonly searchWording = new Map<string, string>();
  /** The routing rules of the site language: the search wording is rewritten into it. */
  private readonly rules: TurnRules;

  constructor(
    private readonly retriever: Retriever,
    private readonly llm: LlmClient,
    private readonly history: ConversationStore,
    private readonly policy: LanguagePolicy,
    private readonly options: SearchPlanOptions,
  ) {
    this.rules = turnRules(policy.default);
  }

  /** Remembers the search wording of a turn's question, so the conversation's next question can continue it. */
  remember(conversationId: string, question: string): void {
    this.searchWording.delete(conversationId);
    this.searchWording.set(conversationId, question);
    // Oldest first: a Map iterates in insertion order. Conversations themselves expire in the history store.
    while (this.searchWording.size > MAX_REMEMBERED_SEARCHES) this.searchWording.delete(this.searchWording.keys().next().value as string);
  }

  /** Whether a word of the search wording or of the conversation it continues is in the indexed data. A failed lookup says yes. */
  private async inData(question: string, previous: string | undefined): Promise<boolean> {
    try {
      return await this.retriever.hasLexicalMatch(turnQueries(question, previous, this.rules).map((q) => q.text));
    } catch {
      return true;
    }
  }

  private async rewrite(question: string, signal?: AbortSignal): Promise<string | undefined> {
    const siteLanguage = languageName(this.policy.default) ?? 'the language of the site';
    return rewriteForSearch(this.llm, question, siteLanguage, signal);
  }

  /**
   * How this turn searches, and whether the site's data has anything to say about it at all.
   *
   * The index is written in the site language. A question in another language is rewritten into it
   * first, so retrieval and the data check both work for any visitor language. A question in the
   * site language whose words are nowhere in the data gets one rewrite as a second try, which fixes
   * a typo ("Хто дирктор?"). Only then is "not in data" final. Every failure (the model, the lookup)
   * falls back to searching with the visitor's own words and lets the question through.
   */
  async plan(message: string, conversationId: string | undefined, language: string, smallTalk: boolean, signal?: AbortSignal): Promise<SearchPlan> {
    const original = normalizeQuestion(message, this.rules);
    const previous =
      (conversationId ? this.searchWording.get(conversationId) : undefined) ??
      (conversationId ? this.history.get(conversationId).findLast((m) => m.role === 'user')?.content : undefined);
    const plan: SearchPlan = { question: original, previous, inData: true, rewriteMs: 0 };
    if (smallTalk) return plan;

    const rewriting = this.options.rewriteQueries === true;
    const timedRewrite = async () => {
      const started = performance.now();
      const rewritten = await this.rewrite(original, signal);
      plan.rewriteMs += performance.now() - started;
      if (rewritten) plan.question = rewritten;
      return rewritten;
    };

    const foreign = language !== this.policy.default;
    const rewritten = rewriting && foreign ? await timedRewrite() : undefined;
    const dataCheck = this.options.topicFromData ?? 'off';
    if (dataCheck === 'off' || hasSiteTopic(message, this.options.topics ?? [])) return plan;
    // A foreign question that could not be put into the site language shares no words with the index
    // by nature; the model reads the context across languages and decides.
    if (foreign && !rewritten) return plan;

    plan.inData = await this.inData(plan.question, previous);
    if (!plan.inData && rewriting && !foreign && (await timedRewrite())) plan.inData = await this.inData(plan.question, previous);
    return plan;
  }
}
