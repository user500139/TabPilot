import { context, search } from './context';
import { HistoryDatabase } from './storage';
import type { ContextOptions } from './types';

export * from './types';

export class HistoryStore extends HistoryDatabase {
  searchHistory(conversationId: string, query: string, limit?: number) {
    return search(this, conversationId, query, limit);
  }
  buildContext(conversationId: string, options: ContextOptions = {}) {
    return context(this, conversationId, options);
  }
}

export const historyStore = new HistoryStore();
