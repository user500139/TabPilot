import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HistoryStore } from './index';

const key = 'a'.repeat(64);
const otherKey = 'b'.repeat(64);

// Legacy schemas with a sent action, an old unbound task and numbered messages.
function seedHistory(name: string, version: number) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(name, version);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => { open.result.close(); resolve(); };
    open.onupgradeneeded = () => {
      const db = open.result;
      const time = { createdAt: 123, updatedAt: 456 };
      const conversationId = 'old';
      db.createObjectStore('conversations', { keyPath: 'id' })
        .add({ ...time, id: conversationId, title: '旧对话', lastSeq: 1 });
      const messages = db.createObjectStore('messages', { keyPath: 'id' });
      messages.createIndex('conversationSeq', ['conversationId', 'seq'], { unique: true });
      messages.createIndex('resultSeq', ['conversationId', 'hasData', 'seq']);
      messages.add({ id: 'm', conversationId, taskId: 'send', role: 'user', text: '老消息', seq: 1, hasData: 0, createdAt: 123 });
      const tasks = db.createObjectStore('tasks', { keyPath: 'id' });
      for (const k of ['conversationId', 'tabId']) tasks.createIndex(k, k);
      tasks.add({ ...time, id: 'send', conversationId, goal: '老消息', tabId: 9, status: 'uncertain', detail: '回执待查' });
      tasks.add({ ...time, id: 'chat', conversationId, goal: '旧聊天', tabId: -8, status: 'running' });
      const actions = db.createObjectStore('actions', { keyPath: ['taskId', 'callId'] });
      actions.createIndex('taskId', 'taskId');
      if (version >= 2) {
        tasks.createIndex('status', 'status');
        tasks.createIndex('tabStatus', ['tabId', 'status']);
        actions.createIndex('status', 'status');
        actions.createIndex('submission', ['taskId', 'submissionKey']);
      }
      actions.add({ ...time, taskId: 'send', callId: 'a', tool: 'dom_click', status: 'succeeded',
        args: {}, submissionKey: key, result: { summary: '已派发' } });
      db.createObjectStore('summaries', { keyPath: ['conversationId', 'start'] });
      db.createObjectStore('modelCalls', { keyPath: 'id' }).createIndex('taskId', 'taskId');
    };
  });
}

describe('persistent extension history', () => {
  let db: HistoryStore, name: string, conv: string;
  beforeEach(async () => {
    name = 'test-' + crypto.randomUUID();
    db = new HistoryStore(name);
    conv = (await db.createConversation()).id;
  });
  afterEach(async () => {
    await db.close();
  });

  it.each([1, 2])('upgrades v%i without fabricating replies, losing markers or replaying submissions', async version => {
    await db.close();
    await seedHistory(name + '-legacy', version);
    db = new HistoryStore(name + '-legacy');
    expect(await db.getRun('send')).toMatchObject({ input: '老消息', tabId: 9, detail: '回执待查' });
    expect((await db.getRun('chat'))?.tabId).toBeUndefined();
    expect(await db.recoverInterruptedRuns()).toMatchObject([{ input: '旧聊天', status: 'paused' }]);
    expect(await db.recentSubmissions('old')).toMatchObject([{ taskId: 'send', result: { summary: '已派发' } }]);
    const next = await db.startRun('old', '核对');
    expect(await db.hasPriorSubmission(next.id, key)).toBe(true);
    await db.reserveAction(next.id, 'retry', 'dom_click', {});
    expect(await db.beginDispatched(next.id, 'retry', key)).toBe(false);
    expect(await db.listMessages('old')).toMatchObject([{ id: 'm', seq: 1 }, { role: 'user', seq: 2, text: '核对' }]);
    expect((await db.buildContext('old')).text).toContain('老消息');
  });

  it('retains ordered records and source IDs across a fresh connection', async () => {
    const initial = await db.appendMessage(conv, { role: 'user', text: '筛选 JX-28' });
    const saved = await db.appendMessage(conv, {
      role: 'assistant',
      text: '列出三个',
      data: {
        items: [
          { sku: 'A', price: 120 },
          { sku: 'JX-28', price: 299 },
          { sku: 'C', price: 309 },
        ],
        screenshot: 'secret-image',
        apiKey: 'secret-key',
      },
    });
    await db.close();
    db = new HistoryStore(name);
    expect((await db.listConversations())[0].title).toBe('筛选 JX-28');
    const recovered = await db.readHistory(conv, [saved.id], 1);
    expect(recovered.map((m) => m.id)).toEqual([initial.id, saved.id]);
    expect(recovered[1].data).toEqual({
      items: [
        { price: 120, sku: 'A' },
        { price: 299, sku: 'JX-28' },
        { price: 309, sku: 'C' },
      ],
    });
    expect((await db.buildContext(conv)).text).toContain('JX-28');
  });

  it('scopes Chinese and identifier lookup and neighboring messages to one conversation', async () => {
    const m = await db.appendMessage(conv, { role: 'user', text: '排除商品 A，因为到货时间超过周五。' });
    await db.appendMessage(conv, { role: 'assistant', text: '好的', data: { sku: 'ZX-601' } });
    const other = (await db.createConversation()).id;
    const privateMsg = await db.appendMessage(other, { role: 'user', text: '到货 周五，隔壁会话' });
    expect((await db.searchHistory(conv, '周五 到货'))[0].id).toBe(m.id);
    expect((await db.searchHistory(conv, 'zx-601'))[0].snippet).toContain('ZX-601');
    expect(await db.readHistory(conv, [privateMsg.id], 1)).toEqual([]);
  });

  it('starts one live run and its user message atomically across panels without claiming a tab', async () => {
    const other = new HistoryStore(name);
    try {
      const starts = await Promise.allSettled([db.startRun(conv, '查询'), other.startRun(conv, '冲突')]);
      expect(starts.filter(s => s.status === 'fulfilled')).toHaveLength(1);
      const runs = await db.listRuns(conv);
      expect(runs).toHaveLength(1);
      expect(runs[0].tabId).toBeUndefined();
      expect(await db.listMessages(conv)).toMatchObject([{ taskId: runs[0].id, text: runs[0].input, role: 'user' }]);
      await db.updateRun(runs[0].id, { status: 'awaiting_confirmation' }, 'running');
      await expect(other.startRun(conv, '新一轮')).rejects.toThrow('对话');
      await expect(db.startRun('missing', '无主消息')).rejects.toThrow('会话不存在');
      expect(await db.listRuns('missing')).toEqual([]);
      await db.updateRun(runs[0].id, { status: 'paused' });
      await other.startRun(conv, '新一轮');
      await expect(db.updateRun(runs[0].id, { status: 'running' })).rejects.toThrow('对话');
      expect((await db.listMessages(conv)).map(m => m.seq)).toEqual([1, 2]);
    } finally {
      await other.close();
    }
  });

  it('lets unbound runs in different conversations proceed and locks a tab only when claimed', async () => {
    const a = await db.startRun(conv, '你好');
    const b = await db.startRun((await db.createConversation()).id, '历史查询');
    for (const r of [a, b]) {
      await db.reserveAction(r.id, 'read', 'search_history', {});
      expect(await db.beginDispatched(r.id, 'read')).toBe(true);
    }
    const claims = await Promise.allSettled([a, b].map(r => db.updateRun(r.id, { tabId: 7 }, 'running')));
    expect(claims.filter(c => c.status === 'fulfilled')).toHaveLength(1);
    const [winner, loser] = claims[0].status === 'fulfilled' ? [a, b] : [b, a];
    await db.updateRun(winner.id, { status: 'stopped' });
    await db.updateRun(loser.id, { tabId: 7 });
    await db.markAction(loser.id, 'read', 'succeeded');
    await db.reserveAction(loser.id, 'new', 'dom_click', {});
    expect(await db.beginDispatched(loser.id, 'new')).toBe(false);
    await db.markAction(winner.id, 'read', 'succeeded');
    expect(await db.beginDispatched(loser.id, 'new')).toBe(true);
  });

  it('reserves and dispatches once and protects stopped runs', async () => {
    const task = await db.startRun(conv, '查询');
    const attempts = await Promise.all(
      [1, 2].map(() => db.reserveAction(task.id, '1', 'click', { a: 1, b: 2 })),
    );
    expect(attempts.filter((r) => r.fresh)).toHaveLength(1);
    expect((await db.reserveAction(task.id, '1', 'click', { b: 2, a: 1 })).fresh).toBe(false);
    await expect(db.reserveAction(task.id, '1', 'click', { a: 2 })).rejects.toThrow('不一致');
    await db.reserveAction(task.id, '2', 'click', {});
    const dispatches = await Promise.all(['1', '1', '2'].map((id) => db.beginDispatched(task.id, id)));
    expect(dispatches.filter(Boolean)).toHaveLength(1);
    await db.updateRun(task.id, { status: 'stopped' }, 'running');
    await expect(db.updateRun(task.id, { status: 'completed' })).rejects.toThrow();
    expect(await db.beginDispatched(task.id, '2')).toBe(false);
  });

  it('keeps form values out of the journal and permits observations after an unknown delivery', async () => {
    const t = await db.startRun(conv, '提交');
    const { action } = await db.reserveAction(t.id, 'first', 'dom_fill', {
      value: 'private-value',
      x: 12,
    });
    expect(JSON.stringify(action)).not.toContain('private-value');
    expect(action.args).toMatchObject({ fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), x: 12 });
    await db.reserveAction(t.id, 'next', 'pw_click', {});
    await db.beginDispatched(t.id, 'first');
    await db.markAction(t.id, 'first', 'unknown');
    expect(await db.beginDispatched(t.id, 'next', 'a'.repeat(64))).toBe(false);
    await db.reserveAction(t.id, 'read', 'dom_observe', {});
    expect(await db.beginDispatched(t.id, 'read')).toBe(true);
  });

  it.each(['succeeded', 'unknown', 'dispatched'] as const)(
    'protects a %s submission across runs of the same conversation only', async status => {
      const prior = await db.startRun(conv, '发送');
      await db.reserveAction(prior.id, 'send', 'dom_click', {});
      expect(await db.beginDispatched(prior.id, 'send', key)).toBe(true);
      if (status !== 'dispatched') await db.markAction(prior.id, 'send', status);
      await db.updateRun(prior.id, { status: 'uncertain' });
      const next = await db.startRun(conv, '继续');
      const other = await db.startRun((await db.createConversation()).id, '另一个会话');
      expect(await db.hasPriorSubmission(other.id, key)).toBe(false);
      await db.reserveAction(other.id, 'send', 'dom_click', {});
      expect(await db.beginDispatched(other.id, 'send', key)).toBe(true);
      expect(await db.hasPriorSubmission(next.id, key)).toBe(true);
      expect(await db.hasPriorSubmission(next.id, otherKey)).toBe(false);
      await db.reserveAction(next.id, 'read', 'dom_observe', {});
      expect(await db.beginDispatched(next.id, 'read')).toBe(true);
      await db.markAction(next.id, 'read', 'succeeded');
      await db.reserveAction(next.id, 'different', 'dom_click', {});
      expect(await db.beginDispatched(next.id, 'different', otherKey)).toBe(true);
      await db.markAction(next.id, 'different', 'succeeded');
      await db.reserveAction(next.id, 'repeat', 'pw_click', {});
      expect(await db.beginDispatched(next.id, 'repeat', key)).toBe(false);
      if (status === 'dispatched') {
        expect(await db.beginDispatched(next.id, 'repeat', key, true)).toBe(false);
        await db.markAction(prior.id, 'send', 'unknown');
      }
      expect(await db.beginDispatched(next.id, 'repeat', key, true)).toBe(true);
      await db.markAction(next.id, 'repeat', 'succeeded');
      await db.reserveAction(next.id, 'again', 'pw_click', {});
      expect(await db.beginDispatched(next.id, 'again', key, true)).toBe(false);
      const recent = await db.recentSubmissions(conv);
      expect(recent.map(r => r.callId)).toEqual(['repeat', 'different', 'send']);
      expect(await db.recentSubmissions(conv, 1)).toEqual(recent.slice(0, 1));
      expect(await db.recentSubmissions(conv, 0)).toEqual([]);
    },
  );

  it('keeps business assessments separate, based on a successful observation in the current conversation', async () => {
    const prior = await db.startRun(conv, '提交');
    await db.reserveAction(prior.id, 'post', 'dom_click', { value: '原始参数' });
    await db.beginDispatched(prior.id, 'post', key);
    await db.markAction(prior.id, 'post', 'unknown', { summary: '结果未确认', target: { label: '隐藏字段' } });
    await db.finishWithReply(prior.id, '尚未查到', { status: 'uncertain' });
    const run = await db.startRun(conv, '核对上次');
    const other = await db.startRun((await db.createConversation()).id, '无关会话');
    const assessment = { runId: run.id, observedBy: 'read', outcome: 'confirmed' } as const;
    const record = () => db.recordAssessment(conv, prior.id, 'post', assessment);
    await expect(record()).rejects.toThrow('观察');
    await db.reserveAction(run.id, 'read', 'dom_observe', {});
    await db.beginDispatched(run.id, 'read');
    await expect(record()).rejects.toThrow('观察');
    await db.markAction(run.id, 'read', 'succeeded');
    await expect(db.recordAssessment(conv, other.id, 'post', assessment)).rejects.toThrow('同一对话');
    await expect(db.recordAssessment(conv, prior.id, 'post', { ...assessment, runId: other.id })).rejects.toThrow('同一对话');
    await expect(db.recordAssessment(conv, run.id, 'read', assessment)).rejects.toThrow('已派发');
    await record();
    const recent = await db.recentSubmissions(conv);
    expect(recent).toMatchObject([{ assessment, status: 'unknown', result: { summary: '结果未确认' } }]);
    expect(JSON.stringify(recent)).not.toMatch(/原始参数|隐藏字段/);
    expect(await db.getRun(prior.id)).toMatchObject({ status: 'uncertain' });
    expect(await db.hasPriorSubmission(run.id, key)).toBe(true);
    await db.completeWithAnswer(run.id, '已核实');
    await expect(record()).rejects.toThrow('当前运行');
  });

  it('requires observations from the original site to update an earlier submission', async () => {
    const source = await db.startRun(conv, '提交');
    await db.updateRun(source.id, { tabId: 7, siteKey: 'a'.repeat(64) });
    await db.reserveAction(source.id, 'send', 'dom_click', {});
    await db.beginDispatched(source.id, 'send', key);
    await db.markAction(source.id, 'send', 'unknown');
    await db.updateRun(source.id, { status: 'uncertain' });
    const later = await db.startRun(conv, '查看记录');
    await db.updateRun(later.id, { tabId: 8, siteKey: 'b'.repeat(64) });
    await db.reserveAction(later.id, 'read', 'dom_observe', {});
    await db.beginDispatched(later.id, 'read');
    await db.markAction(later.id, 'read', 'succeeded');
    await expect(db.recordAssessment(conv, source.id, 'send', {
      runId: later.id, observedBy: 'read', outcome: 'confirmed',
    })).rejects.toThrow('原网站');
    expect((await db.recentSubmissions(conv))[0].assessment).toBeUndefined();
  });

  it('recovers a known outcome without undoing the anti-replay guard', async () => {
    const run = await db.startRun(conv, '提交');
    await db.reserveAction(run.id, 'post', 'dom_click', {});
    await db.beginDispatched(run.id, 'post', key);
    await db.markAction(run.id, 'post', 'succeeded');
    await db.recordAssessment(conv, run.id, 'post', { runId: run.id, observedBy: 'post', outcome: 'failed' });
    expect(await db.recoverInterruptedRuns()).toMatchObject([{ status: 'paused' }]);
    const next = await db.startRun(conv, '继续');
    expect(await db.hasPriorSubmission(next.id, key)).toBe(true);
  });

  it('does not summarize an active run when the user adds steering mid-turn', async () => {
    const run = await db.startRun(conv, '初始输入'.repeat(300));
    await db.appendMessage(conv, { role: 'user', text: '只是补充', taskId: run.id });
    const context = await db.buildContext(conv, {
      budgetTokens: 150, summarize: async ({ messages }) => [{ text: '误摘要', sourceIds: [messages[0].id] }],
    });
    expect(context.text).toContain('只是补充');
    expect(await db.listSegments(conv)).toEqual([]);
  });

  it('never appends delayed steering to a different conversation or a closed run', async () => {
    const run = await db.startRun(conv, '打开草稿');
    const other = await db.createConversation();
    const message = { role: 'user', text: '只查看', taskId: run.id } as const;
    await expect(db.appendMessage(other.id, message)).rejects.toThrow('重新发送');
    await db.updateRun(run.id, { status: 'stopped' });
    await expect(db.appendMessage(conv, message)).rejects.toThrow('重新发送');
    expect(await db.listMessages(other.id)).toEqual([]);
    expect(await db.listMessages(conv)).toHaveLength(1);
  });

  it('retries an offline summary from original messages once the model becomes available', async () => {
    const old = await db.appendMessage(conv, {
      role: 'user',
      text: '原始约束' + '商品背景。'.repeat(150),
    });
    await db.appendMessage(conv, { role: 'assistant', text: '收到' });
    await db.appendMessage(conv, { role: 'user', text: '继续' });
    await db.buildContext(conv, {
      budgetTokens: 500,
      summarize: async () => {
        throw new Error('offline');
      },
    });
    expect(await db.listSegments(conv)).toEqual([]);
    await db.buildContext(conv, {
      budgetTokens: 500,
      summarize: async () => [{ text: '原始约束', sourceIds: [old.id] }],
    });
    expect(await db.listSegments(conv)).toHaveLength(1);
  });

  it('atomically writes exactly one final answer and does not finalize a cancelled task', async () => {
    const task = await db.startRun(conv, '回答');
    const answers = await Promise.allSettled([
      db.completeWithAnswer(task.id, 'B'),
      db.completeWithAnswer(task.id, 'B'),
    ]);
    expect(answers.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(await db.getRun(task.id)).toMatchObject({ status: 'completed' });
    expect((await db.listMessages(conv)).map((m) => m.text)).toEqual(['回答', 'B']);
    const other = await db.startRun(conv, '第二次');
    await db.updateRun(other.id, { status: 'stopped' });
    await expect(db.completeWithAnswer(other.id, '迟到')).rejects.toThrow();
    await db.recordModelCall(other.id, { elapsedMs: 30, inputTokens: 42, responseId: 'rsp' });
    expect(await db.listModelCalls(other.id)).toMatchObject([
      { elapsedMs: 30, inputTokens: 42, responseId: 'rsp' },
    ]);
    expect((await db.listMessages(conv)).map(m => m.text)).toEqual(['回答', 'B', '第二次']);
  });

  it('recovers possibly delivered actions as unknown and never dispatches an old reservation', async () => {
    const task = await db.startRun(conv, '报名');
    await db.reserveAction(task.id, 'a', 'submit', {});
    await db.reserveAction(task.id, 'b', 'read', {});
    await db.beginDispatched(task.id, 'a');
    const second = await db.startRun((await db.createConversation()).id, '未提交');
    await db.close();
    db = new HistoryStore(name);
    const recovered = await db.recoverInterruptedRuns();
    expect(recovered.find((t) => t.id === task.id)).toMatchObject({
      status: 'uncertain',
      detail: expect.stringContaining('submit (a)'),
    });
    expect(recovered.find((t) => t.id === second.id)?.status).toBe('paused');
    expect((await db.listActions(task.id)).map((a) => a.status).sort()).toEqual(['rejected', 'unknown']);
    expect(await db.beginDispatched(task.id, 'a')).toBe(false);
    expect(await db.recoverInterruptedRuns()).toEqual([]);
  });

  it('compresses closed turns incrementally, preserves newer constraints and keeps exact result references', async () => {
    const first = await db.appendMessage(conv, {
      role: 'user',
      text: '预算 500 元。' + '旧背景'.repeat(180),
    });
    const exact = await db.appendMessage(conv, {
      role: 'assistant',
      text: '三件商品',
      data: {
        items: [
          { sku: 'B', price: 199 },
          { sku: 'A', price: 229 },
        ],
      },
    });
    const recent = await db.appendMessage(conv, { role: 'user', text: '改成 300 元以内，打开第二件。' });
    let calls = 0;
    const options = {
      budgetTokens: 750,
      summarize: async () => {
        calls++;
        return [
          { text: '旧预算为 500 元', sourceIds: [first.id] },
          { text: 'invented', sourceIds: ['unknown source'] },
        ];
      },
    };
    const answer = await db.buildContext(conv, options);
    expect(answer.estimatedTokens).toBeLessThanOrEqual(options.budgetTokens);
    expect(answer.text).toContain(recent.text);
    expect(answer.text).toContain(exact.id);
    expect(answer.text.indexOf('"sku":"B"')).toBeLessThan(answer.text.indexOf('"sku":"A"'));
    expect(answer.text).toContain(first.id);
    expect(answer.text).not.toContain('invented');
    expect((await db.readHistory(conv, [first.id]))[0].text).toBe(first.text);
    await db.buildContext(conv, options);
    expect(calls).toBe(1);
  });

  it('keeps tool request and reply together even when a pair would exceed the context budget', async () => {
    await db.appendMessage(conv, { role: 'user', text: '检查状态' });
    const q = await db.appendMessage(conv, { role: 'assistant', callId: 'pair', text: 'call' });
    const r = await db.appendMessage(conv, { role: 'tool', callId: 'pair', text: 'reply'.repeat(100) });
    const small = await db.buildContext(conv, { budgetTokens: 200 });
    expect(small.text.includes(q.id)).toBe(small.text.includes(r.id));
    const large = await db.buildContext(conv, { budgetTokens: 1500 });
    expect(large.text).toContain(q.id);
    expect(large.text).toContain(r.id);
  });
});
