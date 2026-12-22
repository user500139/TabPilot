import type { NativeClient } from '../native';
import type {
  Action,
  Assessment,
  Conversation,
  HistoryHit,
  HistoryMessage,
  NewMessage,
  Run,
  RunStatus,
} from '../../host/src/history-types';
import type { PageObservation } from '../browser';
import { actionDescriptor } from './action-descriptor';
export type * from '../../host/src/history-types';

export type ObservedPage = Pick<PageObservation, 'text' | 'url' | 'title' | 'rows' | 'tables'> & {
  controls?: (Pick<PageObservation['controls'][number], 'label' | 'rowHint' | 'href'> & { ref?: string })[];
  links?: string[][]; // Older archives.
};

export class HistoryStore {
  private client?: Pick<NativeClient, 'request'>;
  connect(client: Pick<NativeClient, 'request'>) {
    this.client = client;
  }
  private async call<T>(name: string, ...args: unknown[]): Promise<T> {
    if (!this.client) throw new Error('本机会话未连接');
    return this.client.request<T>('pi.history', { name, args });
  }
  listConversations() {
    return this.call<Conversation[]>('listConversations');
  }
  createConversation(title = '新对话') {
    return this.call<Conversation>('createConversation', title);
  }
  listMessages(id: string) {
    return this.call<HistoryMessage[]>('listMessages', id);
  }
  listRuns(id: string) {
    return this.call<Run[]>('listRuns', id);
  }
  listActions(id: string) {
    return this.call<Action[]>('listActions', id);
  }
  startRun(id: string, text: string) {
    return this.call<Run>('startRun', id, text);
  }
  getRun(id: string) {
    return this.call<Run>('getRun', id);
  }
  updateRun(id: string, patch: Partial<Run>, expected?: RunStatus) {
    return this.call<Run>('updateRun', id, patch, ...(expected ? [expected] : []));
  }
  finishWithReply(id: string, text: string, patch: Partial<Run>, data?: unknown) {
    return this.call<HistoryMessage>('finishWithReply', id, text, patch, data);
  }
  appendMessage(id: string, message: NewMessage) {
    return this.call<HistoryMessage>('appendMessage', id, message);
  }
  searchHistory(id: string, query: string, limit = 8) {
    return this.call<HistoryHit[]>('searchHistory', id, query, limit);
  }
  searchHistoryPage(id: string, query: string, offset: number) {
    return this.call<{ matches: HistoryHit[]; total: number; offset: number; nextOffset: number | null }>(
      'searchHistory', id, query, 8, offset,
    );
  }
  readHistory(id: string, ids: string[], radius = 0) {
    return this.call<HistoryMessage[]>('readHistory', id, ids, radius);
  }
  async reserveAction(id: string, call: string, tool: string, args: unknown, sequence?: number) {
    const descriptor = await actionDescriptor(args);
    return this.call<{ fresh: boolean; action: Action; replay?: { text: string; image?: string; error: boolean } }>(
      'reserveAction',
      id,
      call,
      tool,
      descriptor,
      sequence,
    );
  }
  beginDispatched(id: string, call: string, key?: string, repeat = false) {
    return this.call<boolean>('beginDispatched', id, call, key, repeat);
  }
  markAction(id: string, call: string, status: Action['status'], result?: unknown) {
    return this.call<Action>('markAction', id, call, status, result);
  }
  hasPriorSubmission(id: string, key: string) {
    return this.call<boolean>('hasPriorSubmission', id, key);
  }
  hasObservedUrl(id: string, url: string) {
    return this.call<boolean>('hasObservedUrl', id, url);
  }
  recentSubmissions(id: string, limit = 5) {
    return this.call<Action[]>('recentSubmissions', id, limit);
  }
  recordAssessment(id: string, source: string, call: string, assessment: Assessment) {
    return this.call<void>('recordAssessment', id, source, call, assessment);
  }
  reading(id: string, call: string) {
    return this.call<unknown>('reading', id, call);
  }
  observation(id: string, call: string) {
    return this.call<ObservedPage | undefined>('observation', id, call);
  }
}

export const historyStore = new HistoryStore();
