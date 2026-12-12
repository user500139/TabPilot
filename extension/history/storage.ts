import type {
  Action,
  ActionStatus,
  Assessment,
  Conversation,
  HistoryMessage,
  HistorySegment,
  NewMessage,
  Run,
  RunStatus,
  ModelCallInfo,
  ModelCallRecord,
} from './types';

type Store = 'conversations' | 'messages' | 'tasks' | 'actions' | 'summaries' | 'modelCalls';
const live = (s: RunStatus) => s === 'running' || s === 'awaiting_confirmation';
const terminal = (s: RunStatus) => s === 'completed' || s === 'failed' || s === 'stopped';
const key = () => crypto.randomUUID();
const compoundRange = (id: string, start = 0, end = Number.MAX_SAFE_INTEGER) =>
  IDBKeyRange.bound([id, start], [id, end]);

// Keep the v2 stores and foreign keys. A negative tab ID was a window placeholder.
type StoredRun = Run | (Omit<Run, 'input'> & { goal: string });
function asRun(record: StoredRun): Run {
  if ('input' in record) return record;
  const { goal, tabId, ...rest } = record;
  return { ...rest, input: goal, ...(tabId !== undefined && tabId >= 0 && { tabId }) };
}

function sent(action: Action) {
  return !!action.submissionKey && ['dispatched', 'succeeded', 'unknown'].includes(action.status);
}

function unresolved(action: Action) {
  return !action.assessment || action.assessment.outcome === 'unknown';
}

// Only submission rows need denormalized keys for conversation-wide lookups.
function indexSubmissions(actions: IDBObjectStore, tasks: IDBObjectStore) {
  const old = actions.index('submission').openCursor();
  old.onsuccess = () => {
    const row = old.result;
    if (!row) return;
    const owner = tasks.get(row.value.taskId);
    owner.onsuccess = () => {
      if (owner.result) row.update({
        ...row.value,
        conversationId: owner.result.conversationId,
        submissionOrder: row.value.createdAt,
      });
      row.continue();
    };
  };
}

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
      const open = indexedDB.open(this.name, 3);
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
        const actions = tx.objectStore('actions');
        if (event.oldVersion < 2) {
          tasks.createIndex('tabStatus', ['tabId', 'status']);
          tasks.createIndex('status', 'status');
          actions.createIndex('status', 'status');
          actions.createIndex('submission', ['taskId', 'submissionKey']);
        }
        if (event.oldVersion < 3) {
          tasks.createIndex('conversationStatus', ['conversationId', 'status']);
          actions.createIndex('conversationSubmission', ['conversationId', 'submissionKey']);
          actions.createIndex('recentSubmission', ['conversationId', 'submissionOrder']);
          if (event.oldVersion > 0) indexSubmissions(actions, tasks);
        }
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
    return this.tx(['conversations', 'messages', 'tasks'], 'readwrite', async tx => {
      // A steering message can race with cancellation or the final answer.
      if (input.taskId !== undefined) {
        const run: StoredRun | undefined = await request(tx.objectStore('tasks').get(input.taskId));
        if (run?.conversationId !== conversationId || run.status !== 'running')
          throw new Error('此对话已不在本轮运行中，请重新发送');
      }
      return this.insertMessage(tx, conversationId, input);
    });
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
      const run: StoredRun | undefined = await request(store.get(taskId));
      if (run?.status !== 'running') throw new Error('本轮已结束或暂停');
      const reply = await this.insertMessage(tx, run.conversationId, {
        role: 'assistant',
        text,
        data,
        taskId,
      });
      await request(store.put({ ...run, ...outcome, updatedAt: reply.createdAt }));
      return reply;
    });
  }

  async recordModelCall(taskId: string, info: ModelCallInfo): Promise<void> {
    await this.tx(['tasks', 'modelCalls'], 'readwrite', async (tx) => {
      if (!(await request(tx.objectStore('tasks').getKey(taskId)))) throw new Error('运行记录不存在');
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

  async startRun(conversationId: string, input: string): Promise<Run> {
    if (!input.trim()) throw new Error('消息不能为空');
    return this.tx(['conversations', 'messages', 'tasks'], 'readwrite', async (tx) => {
      const store = tx.objectStore('tasks');
      await this.ensureFree(store, 'conversationStatus', conversationId);
      const now = Date.now();
      const run: Run = {
        id: key(),
        conversationId,
        input,
        status: 'running',
        createdAt: now,
        updatedAt: now,
      };
      await request(store.add(run));
      await this.insertMessage(tx, conversationId, { role: 'user', taskId: run.id, text: input });
      return run;
    });
  }

  private async ensureFree(
    store: IDBObjectStore,
    index: 'tabStatus' | 'conversationStatus',
    id: number | string,
    except?: string,
  ) {
    for (const status of ['running', 'awaiting_confirmation']) {
      const occupied = await request(store.index(index).getAllKeys([id, status]));
      if (occupied.some((key) => key !== except)) {
        throw new Error(index === 'tabStatus' ? '此标签页已有运行中的任务' : '此对话正在运行');
      }
    }
  }

  async getRun(id: string): Promise<Run | undefined> {
    const row: StoredRun | undefined = await this.tx(['tasks'], 'readonly', tx => request(tx.objectStore('tasks').get(id)));
    return row && asRun(row);
  }

  async listRuns(conversationId: string): Promise<Run[]> {
    const rows: StoredRun[] = await this.tx(['tasks'], 'readonly', (tx) =>
      request(tx.objectStore('tasks').index('conversationId').getAll(conversationId)),
    );
    return rows.map(asRun).sort((a, b) => b.createdAt - a.createdAt);
  }

  async updateRun(
    id: string,
    patch: Partial<Pick<Run, 'status' | 'detail' | 'tabId' | 'siteKey'>>,
    expectedStatus?: RunStatus | RunStatus[],
  ): Promise<Run> {
    return this.tx(['tasks'], 'readwrite', async (tx) => {
      const store = tx.objectStore('tasks');
      const row: StoredRun | undefined = await request(store.get(id));
      if (!row) throw new Error('运行记录不存在');
      const run = asRun(row);
      const expected = typeof expectedStatus === 'string' ? [expectedStatus] : expectedStatus;
      if (
        (expected && !expected.includes(run.status)) ||
        (terminal(run.status) && patch.status !== run.status)
      ) {
        throw new Error('运行状态已变化');
      }
      if (patch.siteKey !== undefined && (!sha256.test(patch.siteKey) || (run.siteKey && run.siteKey !== patch.siteKey)))
        throw new Error('网页授权范围已变化');
      const updated = { ...run, ...patch, updatedAt: Date.now() };
      if (live(updated.status)) {
        if (!live(run.status)) await this.ensureFree(store, 'conversationStatus', run.conversationId, id);
        if (updated.tabId !== undefined && (!live(run.status) || updated.tabId !== run.tabId)) {
          if (!Number.isSafeInteger(updated.tabId) || updated.tabId < 0) throw new Error('无效的标签页');
          await this.ensureFree(store, 'tabStatus', updated.tabId, id);
        }
      }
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
      const run: StoredRun | undefined = await request(tx.objectStore('tasks').get(taskId));
      if (run?.status !== 'running') throw new Error('本轮未运行');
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

  async hasPriorSubmission(runId: string, submissionKey: string): Promise<boolean> {
    if (!sha256.test(submissionKey)) throw new Error('提交指纹应为 SHA-256 十六进制摘要');
    return this.tx(['tasks', 'actions'], 'readonly', async (tx) => {
      const run: StoredRun | undefined = await request(tx.objectStore('tasks').get(runId));
      if (!run) throw new Error('运行记录不存在');
      const index = tx.objectStore('actions').index('conversationSubmission');
      const matches: Action[] = await request(index.getAll([run.conversationId, submissionKey]));
      return matches.some(a => a.taskId !== runId && sent(a));
    });
  }

  // The earlier lookup is only a UI hint. Recheck in the transaction that claims the action.
  async beginDispatched(taskId: string, callId: string, submissionKey?: string, allowRepeat = false): Promise<boolean> {
    if (submissionKey !== undefined && !sha256.test(submissionKey)) {
      throw new Error('提交指纹应为 SHA-256 十六进制摘要');
    }
    return this.tx(['tasks', 'actions'], 'readwrite', async (tx) => {
      const store = tx.objectStore('actions');
      const action: Action | undefined = await request(store.get([taskId, callId]));
      const runs = tx.objectStore('tasks');
      const run: StoredRun | undefined = await request(runs.get(taskId));
      if (run?.status !== 'running' || action?.status !== 'reserved') return false;
      // The number of in-flight operations is bounded by active tabs, regardless of transcript size.
      const inflight: Action[] = await request(store.index('status').getAll('dispatched'));
      for (const active of inflight) {
        if (active.taskId === taskId) return false;
        if (run.tabId === undefined) continue;
        const owner: StoredRun | undefined = await request(runs.get(active.taskId));
        if (owner?.tabId === run.tabId) return false;
      }
      const dispatch = { ...action, status: 'dispatched', updatedAt: Date.now() };
      if (!submissionKey) {
        await request(store.put(dispatch));
        return true;
      }
      const current: Action[] = await request(store.index('taskId').getAll(taskId));
      if (current.some(a => a.status === 'unknown' && unresolved(a))) return false;
      const { conversationId } = run;
      const matches: Action[] = await request(
        store.index('conversationSubmission').getAll([conversationId, submissionKey]),
      );
      if (matches.some(a => sent(a) && (a.taskId === taskId || a.status === 'dispatched' || !allowRepeat)))
        return false;
      // Keep stable ordering even if two actions share the same millisecond.
      const last = await request(store.index('recentSubmission').openKeyCursor(compoundRange(conversationId), 'prev'));
      const previous = last ? (last.key as [string, number])[1] : 0;
      const submissionOrder = Math.max(dispatch.updatedAt, previous + 1);
      await request(store.put({ ...dispatch, submissionKey, siteKey: run.siteKey, conversationId, submissionOrder }));
      return true;
    });
  }

  async recordAssessment(
    conversationId: string,
    sourceRunId: string,
    callId: string,
    assessment: Assessment,
  ): Promise<void> {
    const { runId, observedBy, outcome } = assessment;
    if (!['confirmed', 'failed', 'unknown'].includes(outcome)) throw new Error('无效的核验结论');
    await this.tx(['tasks', 'actions'], 'readwrite', async tx => {
      const runs = tx.objectStore('tasks');
      const actions = tx.objectStore('actions');
      const source: StoredRun | undefined = await request(runs.get(sourceRunId));
      const current: StoredRun | undefined = await request(runs.get(runId));
      if (source?.conversationId !== conversationId || current?.conversationId !== conversationId ||
          current.status !== 'running') throw new Error('核验须在同一对话的当前运行中完成');
      const submission: Action | undefined = await request(actions.get([sourceRunId, callId]));
      if (!submission || !sent(submission)) throw new Error('未找到已派发的提交');
      if (submission.siteKey && current.siteKey !== submission.siteKey)
        throw new Error('需要在原网站核对操作');
      const observation: Action | undefined = await request(actions.get([runId, observedBy]));
      if (observation?.status !== 'succeeded' || observation.updatedAt < submission.createdAt)
        throw new Error('请使用本轮提交后成功的网页观察核验');
      await request(actions.put({ ...submission, assessment: { runId, observedBy, outcome } }));
    });
  }

  async recentSubmissions(conversationId: string, limit = 5): Promise<Action[]> {
    const count = Math.max(0, Math.floor(limit));
    if (!count) return [];
    return this.tx(['actions'], 'readonly', tx => new Promise<Action[]>((resolve, reject) => {
      const rows: Action[] = [];
      const index = tx.objectStore('actions').index('recentSubmission');
      const cursor = index.openCursor(compoundRange(conversationId), 'prev');
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return resolve(rows);
        const action: Action = row.value;
        if (sent(action)) {
          const { taskId, callId, tool, status, createdAt, updatedAt, submissionKey, siteKey, assessment } = action;
          const summary = (action.result as { summary?: unknown } | undefined)?.summary;
          rows.push({
            taskId, callId, tool, status, createdAt, updatedAt, submissionKey, siteKey, assessment, args: {},
            ...(typeof summary === 'string' && { result: { summary: summary.slice(0, 240) } }),
          });
        }
        if (rows.length >= count) return resolve(rows);
        row.continue();
      };
    }));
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

  async recoverInterruptedRuns(): Promise<Run[]> {
    return this.tx(['tasks', 'actions'], 'readwrite', async (tx) => {
      const tasks = tx.objectStore('tasks');
      const actions = tx.objectStore('actions');
      const restored: Run[] = [];
      const activeRuns: StoredRun[] = [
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
      for (const record of activeRuns) {
        const rows: Action[] = await request(actions.index('taskId').getAll(record.id));
        const unknown = rows.filter(a => (a.status === 'unknown' || sent(a)) && unresolved(a));
        const restoredRun: Run = {
          ...asRun(record),
          status: unknown.length ? 'uncertain' : 'paused',
          detail: unknown.length
            ? '以下动作已发出，需核对结果：' +
              unknown.map((a) => a.tool + ' (' + a.callId + ')').join('、')
            : '本轮已中断，可以在对话中继续',
          updatedAt: Date.now(),
        };
        await request(tasks.put(restoredRun));
        restored.push(restoredRun);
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
