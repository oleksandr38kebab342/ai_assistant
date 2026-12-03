import type { ChatMessage } from '../llm/types.js';

interface Conversation {
  messages: ChatMessage[];
  updatedAt: number;
}

/** In-memory dialog history: last N messages per conversation, expired after a period of inactivity. */
export class ConversationStore {
  private readonly conversations = new Map<string, Conversation>();

  constructor(
    private readonly maxMessages: number,
    private readonly ttlMs: number,
    private readonly maxConversations = 5000,
  ) {}

  get(id: string): ChatMessage[] {
    const conversation = this.conversations.get(id);
    if (!conversation) return [];
    if (Date.now() - conversation.updatedAt > this.ttlMs) {
      this.conversations.delete(id);
      return [];
    }
    return [...conversation.messages];
  }

  append(id: string, ...messages: ChatMessage[]): void {
    const current = this.get(id);
    const updated = [...current, ...messages].slice(-this.maxMessages);
    this.conversations.delete(id);
    this.conversations.set(id, { messages: updated, updatedAt: Date.now() });
    this.evict();
  }

  private evict(): void {
    const now = Date.now();
    for (const [id, c] of this.conversations) {
      if (this.conversations.size <= this.maxConversations && now - c.updatedAt <= this.ttlMs) break;
      // Map keeps insertion order and append() re-inserts: the first entries are the least recently used.
      this.conversations.delete(id);
    }
  }
}
