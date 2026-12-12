import type {
  Action,
  ActionStatus,
  Conversation,
  HistoryMessage,
  HistorySegment,
  NewMessage,
  Task,
  TaskStatus,
  ModelCallInfo,
  ModelCallRecord,
} from './types';

type Store = 'conversations' | 'messages' | 'tasks' | 'actions' | 'summaries' | 'modelCalls';
const live = (s: TaskStatus) => s === 'running' || s === 'awaiting_confirmation';
const terminal = (s: TaskStatus) => s === 'completed' || s === 'failed' || s === 'stopped';
const key = () => crypto.randomUUID();
const compoundRange = (id: string, start = 0, end = Number.MAX_SAFE_INTEGER) =>
  IDBKeyRange.bound([id, start], [id, end]);

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Browser snapshots stay in memory. Durable data is limited to tool summaries and selected results. */
export function durableData(value: unknown): unknown {
  if (typeof value === 'string' && /^data:image\//i.test(value)) return '[image omitted]';
  if (Array.isArray(value)) return value.map(durableData);
  if (!value || typeof value !== 'object') return value;
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (
      /^(screenshot|imageBase64|api[_-]?key|password|authorization|cookie|access[_-]?token|html|outerhtml)$/i.test(
        k,
      )
    )
      continue;
    clean[k] = durableData(v);
  }
  return clean;
}

export function canonicalJson(input: unknown) {
  return JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

const sha256 = /^[a-f0-9]{64}$/;

async function actionDescriptor(args: unknown): Promise<Record<string, string | number>> {
  const source = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  let fingerprint = source.fingerprint;
  if (typeof fingerprint !== 'string' || !sha256.test(fingerprint)) {
    const canonical = canonicalJson(args);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical ?? 'null'));
    fingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const descriptor: Record<string, string | number> = { fingerprint: fingerprint as string };
  for (const key of ['x', 'y', 'endX', 'endY', 'delta']) {
    const coordinate = source[key];
    if (typeof coordinate === 'number' && Number.isFinite(coordinate)) descriptor[key] = coordinate;
  }
  return descriptor;
}

export class HistoryDatabase {
  private connection?: Promise<IDBDatabase>;
  constructor(private readonly name = 'tab-pilot-history') {}

  private open(): Promise<IDBDatabase> {
    if (this.connection) return this.connection;
    this.connection = new Promise((resolve, reject) => {
      const open = indexedDB.open(this.name, 2);
      open.onupgradeneeded = (event) => {
        const db = open.result;
        if (event.oldVersion === 0) {
          db.createObjectStore('conversations', { keyPath: 'id' });
          const messages = db.createObjectStore('messages', { keyPath: 'id' });
          messages.createIndex('conversationSeq', ['conversationId', 'seq'], { unique: true });
          messages.createIndex('resultSeq', ['conversationId', 'hasData', 'seq']);
          const tasks = db.createObjectStore('tasks', { keyPath: 'id' });
          tasks.createIndex('conversationId', 'conversationId');
          tasks.createIndex('tabId', 'tabId');
          const actions = db.createObjectStore('actions', { keyPath: ['taskId', 'callId'] });
          actions.createIndex('taskId', 'taskId');
          const modelCalls = db.createObjectStore('modelCalls', { keyPath: 'id' });
          modelCalls.createIndex('taskId', 'taskId');
          db.createObjectStore('summaries', { keyPath: ['conversationId', 'start'] });
        }
        const tx = open.transaction!;
        const tasks = tx.objectStore('tasks');
        tasks.createIndex('tabStatus', ['tabId', 'status']);
        tasks.createIndex('status', 'status');
        const actions = tx.objectStore('actions');
        actions.createIndex('status', 'status');
        actions.createIndex('submission', ['taskId', 'submissionKey']);
      };
      open.onsuccess = () => {
        open.result.onversionchange = () => {
          open.result.close();
          this.connection = undefined;
        };
        resolve(open.result);
      };
      open.onerror = () => {
        this.connection = undefined;
        reject(open.error);
      };
    });
    return this.connection!;
  }

  async close() {
    (await this.connection)?.close();
    this.connection = undefined;
  }

  private async tx<T>(
    stores: Store[],
    mode: IDBTransactionMode,
    run: (tx: IDBTransaction) => Promise<T>,
  ) {
    const tx = (await this.open()).transaction(stores, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('历史记录事务已中断'));
    });
    try {
      const result = await run(tx);
      await done;
      return result;
    } catch (e) {
      try {
        tx.abort();
      } catch {
        /* The transaction may already have ended. */
      }
      await done.catch(() => {});
      throw e;
    }
  }

  async createConversation(title = '新对话'): Promise<Conversation> {
    const now = Date.now();
    const conversation = { id: key(), title, createdAt: now, updatedAt: now };
    await this.tx(['conversations'], 'readwrite', async (tx) => {
      await request(tx.objectStore('conversations').add({ ...conversation, lastSeq: 0 }));
    });
    return conversation;
  }

  async listConversations(): Promise<Conversation[]> {
    const rows = await this.tx(['conversations'], 'readonly', (tx) =>
      request(tx.objectStore('conversations').getAll()),
    );
    return rows.sort((a, b) => b.updatedAt - a.updatedAt).map(({ lastSeq: _, ...c }) => c);
  }

  async appendMessage(conversationId: string, input: NewMessage): Promise<HistoryMessage> {
    return this.tx(['conversations', 'messages'], 'readwrite', (tx) =>
      this.insertMessage(tx, conversationId, input),
    );
  }

  private async insertMessage(
    tx: IDBTransaction,
    conversationId: string,
    input: NewMessage,
  ): Promise<HistoryMessage> {
    const conversations = tx.objectStore('conversations');
    const conversation = await request(conversations.get(conversationId));
    if (!conversation) throw new Error('会话不存在');
    const seq = ++conversation.lastSeq;
    const now = Date.now();
    const message = {
      ...input,
      data: durableData(input.data),
      id: key(),
      conversationId,
      seq,
      createdAt: now,
    };
    conversation.updatedAt = now;
    if (conversation.title === '新对话' && input.role === 'user') {
      conversation.title = input.text.trim().slice(0, 48) || conversation.title;
    }
    await request(tx.objectStore('messages').add({ ...message, hasData: message.data != null ? 1 : 0 }));
    await request(conversations.put(conversation));
    return message;
  }

  async completeWithAnswer(taskId: string, text: string, data?: unknown): Promise<HistoryMessage> {
    return this.finishWithReply(taskId, text, { status: 'completed' }, data);
  }

  async finishWithReply(
    taskId: string,
    text: string,
    outcome: { status: 'completed' | 'paused' | 'uncertain'; detail?: string },
    data?: unknown,
  ): Promise<HistoryMessage> {
    return this.tx(['tasks', 'conversations', 'messages'], 'readwrite', async (tx) => {
      const store = tx.objectStore('tasks');
      const task: Task | undefined = await request(store.get(taskId));
      if (task?.status !== 'running') throw new Error('任务已结束或暂停');
      const reply = await this.insertMessage(tx, task.conversationId, {
        role: 'assistant',
        text,
        data,
        taskId,
      });
      await request(store.put({ ...task, ...outcome, updatedAt: reply.createdAt }));
      return reply;
    });
  }

  async recordModelCall(taskId: string, info: ModelCallInfo): Promise<void> {
    await this.tx(['tasks', 'modelCalls'], 'readwrite', async (tx) => {
      if (!(await request(tx.objectStore('tasks').getKey(taskId)))) throw new Error('任务不存在');
      // Persist only this allowlist; provider payloads and model inputs can contain private page data.
      const { responseId, callId, model, elapsedMs, inputTokens, outputTokens, error } = info;
      const record: ModelCallRecord = {
        id: key(),
        taskId,
        createdAt: Date.now(),
        responseId,
        callId,
        model,
        elapsedMs,
        inputTokens,
        outputTokens,
        error: error?.slice(0, 180),
      };
      await request(tx.objectStore('modelCalls').add(record));
    });
  }

  async listModelCalls(taskId: string): Promise<ModelCallRecord[]> {
    const rows: ModelCallRecord[] = await this.tx(['modelCalls'], 'readonly', (tx) =>
      request(tx.objectStore('modelCalls').index('taskId').getAll(taskId)),
    );
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  listMessages(conversationId: string, afterSeq = 0): Promise<HistoryMessage[]> {
    return this.tx(['messages'], 'readonly', (tx) =>
      request(
        tx
          .objectStore('messages')
          .index('conversationSeq')
          .getAll(compoundRange(conversationId, afterSeq + 1)),
      ),
    );
  }

  async visitMessages(conversationId: string, visit: (message: HistoryMessage) => void): Promise<void> {
    await this.tx(
      ['messages'],
      'readonly',
      (tx) =>
        new Promise<void>((resolve, reject) => {
          const cursor = tx
            .objectStore('messages')
            .index('conversationSeq')
            .openCursor(compoundRange(conversationId));
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            if (!cursor.result) {
              resolve();
              return;
            }
            try {
              visit(cursor.result.value);
              cursor.result.continue();
            } catch (e) {
              reject(e);
            }
          };
        }),
    );
  }

  async recentResults(conversationId: string, limit = 20): Promise<HistoryMessage[]> {
    const range = IDBKeyRange.bound([conversationId, 1, 0], [conversationId, 1, Number.MAX_SAFE_INTEGER]);
    return this.tx(
      ['messages'],
      'readonly',
      (tx) =>
        new Promise<HistoryMessage[]>((resolve, reject) => {
          const rows: HistoryMessage[] = [];
          const cursor = tx.objectStore('messages').index('resultSeq').openCursor(range, 'prev');
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            if (!cursor.result || rows.length >= limit) {
              resolve(rows);
              return;
            }
            rows.push(cursor.result.value);
            cursor.result.continue();
          };
        }),
    );
  }

  async readHistory(
    conversationId: string,
    messageIds: string[],
    neighbors = 0,
  ): Promise<HistoryMessage[]> {
    const radius = Math.max(0, Math.min(3, Math.floor(neighbors) || 0));
    return this.tx(['messages'], 'readonly', async (tx) => {
      const messages = tx.objectStore('messages');
      const found = new Map<string, HistoryMessage>();
      for (const id of [...new Set(messageIds)].slice(0, 10)) {
        const message: HistoryMessage | undefined = await request(messages.get(id));
        if (message?.conversationId !== conversationId) continue;
        const nearby: HistoryMessage[] = radius
          ? await request(
              messages
                .index('conversationSeq')
                .getAll(
                  compoundRange(conversationId, Math.max(1, message.seq - radius), message.seq + radius),
                ),
            )
          : [message];
        for (const m of nearby) found.set(m.id, m);
      }
      return [...found.values()].sort((a, b) => a.seq - b.seq);
    });
  }

  async createTask(conversationId: string, tabId: number, goal: string): Promise<Task> {
    return this.tx(['conversations', 'tasks'], 'readwrite', async (tx) => {
      if (!(await request(tx.objectStore('conversations').getKey(conversationId))))
        throw new Error('会话不存在');
      const store = tx.objectStore('tasks');
      await this.ensureTabFree(store, tabId);
      const now = Date.now();
      const task: Task = {
        id: key(),
        conversationId,
        tabId,
        goal,
        status: 'running',
        createdAt: now,
        updatedAt: now,
      };
      await request(store.add(task));
      return task;
    });
  }

  private async ensureTabFree(store: IDBObjectStore, tabId: number, except?: string) {
    for (const status of ['running', 'awaiting_confirmation']) {
      const occupied = await request(store.index('tabStatus').getAllKeys([tabId, status]));
      if (occupied.some((id) => id !== except)) throw new Error('此标签页已有运行中的任务');
    }
  }

  getTask(id: string): Promise<Task | undefined> {
    return this.tx(['tasks'], 'readonly', (tx) => request(tx.objectStore('tasks').get(id)));
  }

  async listTasks(conversationId: string): Promise<Task[]> {
    const rows: Task[] = await this.tx(['tasks'], 'readonly', (tx) =>
      request(tx.objectStore('tasks').index('conversationId').getAll(conversationId)),
    );
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async updateTask(
    id: string,
    patch: Partial<Pick<Task, 'status' | 'detail' | 'tabId'>>,
    expectedStatus?: TaskStatus | TaskStatus[],
  ): Promise<Task> {
    return this.tx(['tasks'], 'readwrite', async (tx) => {
      const store = tx.objectStore('tasks');
      const task: Task | undefined = await request(store.get(id));
      if (!task) throw new Error('任务不存在');
      const expected = typeof expectedStatus === 'string' ? [expectedStatus] : expectedStatus;
      if (
        (expected && !expected.includes(task.status)) ||
        (terminal(task.status) && patch.status !== task.status)
      ) {
        throw new Error('任务状态已变化');
      }
      if (live(patch.status ?? task.status) && (!live(task.status) || (patch.tabId !== undefined && patch.tabId !== task.tabId)))
        await this.ensureTabFree(store, patch.tabId ?? task.tabId, id);
      const updated = { ...task, ...patch, updatedAt: Date.now() };
      await request(store.put(updated));
      return updated;
    });
  }

  async reserveAction(
    taskId: string,
    callId: string,
    tool: string,
    args: unknown,
  ): Promise<{ fresh: boolean; action: Action }> {
    const descriptor = await actionDescriptor(args);
    return this.tx(['tasks', 'actions'], 'readwrite', async (tx) => {
      const store = tx.objectStore('actions');
      const existing: Action | undefined = await request(store.get([taskId, callId]));
      if (existing) {
        if (
          existing.tool !== tool ||
          (existing.args as { fingerprint?: string })?.fingerprint !== descriptor.fingerprint
        ) {
          throw new Error('重复调用编号的工具或参数不一致');
        }
        return { fresh: false, action: existing };
      }
      const task: Task | undefined = await request(tx.objectStore('tasks').get(taskId));
      if (task?.status !== 'running') throw new Error('任务未运行');
      const now = Date.now();
      const action: Action = {
        taskId,
        callId,
        tool,
        args: descriptor,
        status: 'reserved',
        createdAt: now,
        updatedAt: now,
      };
      await request(store.add(action));
      return { fresh: true, action };
    });
  }

  async beginDispatched(taskId: string, callId: string, submissionKey?: string): Promise<boolean> {
    if (submissionKey !== undefined && !sha256.test(submissionKey)) {
      throw new Error('提交指纹应为 SHA-256 十六进制摘要');
    }
    return this.tx(['tasks', 'actions'], 'readwrite', async (tx) => {
      const store = tx.objectStore('actions');
      const action: Action | undefined = await request(store.get([taskId, callId]));
      const task: Task | undefined = await request(tx.objectStore('tasks').get(taskId));
      if (task?.status !== 'running' || action?.status !== 'reserved') return false;
      // The number of in-flight operations is bounded by active tabs, regardless of transcript size.
      const inflight: Action[] = await request(store.index('status').getAll('dispatched'));
      for (const active of inflight) {
        const owner: Task | undefined = await request(tx.objectStore('tasks').get(active.taskId));
        if (owner?.tabId === task.tabId) return false;
      }
      const taskActions: Action[] = await request(store.index('taskId').getAll(taskId));
      if (taskActions.some((a) => a.status === 'unknown')) return false;
      if (submissionKey) {
        const matches: Action[] = await request(
          store.index('submission').getAll([taskId, submissionKey]),
        );
        if (matches.some((a) => a.status === 'succeeded' || a.status === 'unknown')) return false;
      }
      await request(store.put({ ...action, submissionKey, status: 'dispatched', updatedAt: Date.now() }));
      return true;
    });
  }

  async markAction(
    taskId: string,
    callId: string,
    status: ActionStatus,
    result?: unknown,
  ): Promise<Action> {
    return this.tx(['actions'], 'readwrite', async (tx) => {
      const store = tx.objectStore('actions');
      const prior: Action | undefined = await request(store.get([taskId, callId]));
      if (!prior) throw new Error('动作不存在');
      if (status === prior.status) return prior;
      const allowed: Partial<Record<ActionStatus, ActionStatus[]>> = {
        reserved: ['rejected', 'failed'],
        dispatched: ['unknown', 'succeeded', 'failed', 'rejected'],
        unknown: ['succeeded', 'failed'],
      };
      if (!allowed[prior.status]?.includes(status)) throw new Error('动作状态已变化');
      const action = { ...prior, status, result: durableData(result), updatedAt: Date.now() };
      await request(store.put(action));
      return action;
    });
  }

  async listActions(taskId: string): Promise<Action[]> {
    const rows: Action[] = await this.tx(['actions'], 'readonly', (tx) =>
      request(tx.objectStore('actions').index('taskId').getAll(taskId)),
    );
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  async recoverInterruptedTasks(): Promise<Task[]> {
    return this.tx(['tasks', 'actions'], 'readwrite', async (tx) => {
      const tasks = tx.objectStore('tasks');
      const actions = tx.objectStore('actions');
      const restored: Task[] = [];
      const activeTasks: Task[] = [
        ...(await request(tasks.index('status').getAll('running'))),
        ...(await request(tasks.index('status').getAll('awaiting_confirmation'))),
      ];
      for (const from of ['dispatched', 'reserved']) {
        const unresolved: Action[] = await request(actions.index('status').getAll(from));
        for (const action of unresolved) {
          await request(
            actions.put({
              ...action,
              status: from === 'dispatched' ? 'unknown' : 'rejected',
              updatedAt: Date.now(),
            }),
          );
        }
      }
      for (const task of activeTasks) {
        const rows: Action[] = await request(actions.index('taskId').getAll(task.id));
        const unknown = rows.filter(
          (a) =>
            a.status === 'unknown' ||
            a.status === 'dispatched' ||
            (a.submissionKey && a.status === 'succeeded'),
        );
        const restoredTask: Task = {
          ...task,
          status: unknown.length ? 'uncertain' : 'paused',
          detail: unknown.length
            ? '以下动作已发出，需核对结果：' +
              unknown.map((a) => a.tool + ' (' + a.callId + ')').join('、')
            : '任务已中断，重新授权后可继续',
          updatedAt: Date.now(),
        };
        await request(tasks.put(restoredTask));
        restored.push(restoredTask);
      }
      return restored;
    });
  }

  listSegments(conversationId: string): Promise<HistorySegment[]> {
    return this.tx(['summaries'], 'readonly', (tx) =>
      request(tx.objectStore('summaries').getAll(compoundRange(conversationId))),
    );
  }

  async saveSegment(segment: HistorySegment): Promise<void> {
    await this.tx(['summaries'], 'readwrite', async (tx) => {
      const store = tx.objectStore('summaries');
      // Another panel can finish a summary while this model request is in flight.
      const last = await request(store.openCursor(compoundRange(segment.conversationId), 'prev'));
      if ((last?.value.end ?? 0) + 1 !== segment.start) return;
      await request(store.add(segment));
    });
  }
}
