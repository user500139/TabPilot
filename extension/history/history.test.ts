import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HistoryStore } from './index';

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

  it('reserves and dispatches once, protects stopped tasks, and enforces serial tab actions', async () => {
    const [a, b] = await Promise.allSettled([
      db.createTask(conv, 7, '查询'),
      db.createTask(conv, 7, '冲突'),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    const task = (await db.listTasks(conv))[0];
    const attempts = await Promise.all(
      [1, 2].map(() => db.reserveAction(task.id, '1', 'click', { a: 1, b: 2 })),
    );
    expect(attempts.filter((r) => r.fresh)).toHaveLength(1);
    expect((await db.reserveAction(task.id, '1', 'click', { b: 2, a: 1 })).fresh).toBe(false);
    await expect(db.reserveAction(task.id, '1', 'click', { a: 2 })).rejects.toThrow('不一致');
    await db.reserveAction(task.id, '2', 'click', {});
    const dispatches = await Promise.all(['1', '1', '2'].map((id) => db.beginDispatched(task.id, id)));
    expect(dispatches.filter(Boolean)).toHaveLength(1);
    await db.updateTask(task.id, { status: 'stopped' }, 'running');
    await expect(db.updateTask(task.id, { status: 'completed' })).rejects.toThrow();
    expect(await db.beginDispatched(task.id, '2')).toBe(false);
  });

  it('keeps raw form values out of the action journal and blocks other sends after an unknown delivery', async () => {
    const t = await db.createTask(conv, 15, '提交');
    const { action } = await db.reserveAction(t.id, 'first', 'dom_fill', {
      value: 'private-value',
      x: 12,
    });
    expect(JSON.stringify(action)).not.toContain('private-value');
    expect(action.args).toMatchObject({ fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), x: 12 });
    await db.reserveAction(t.id, 'next', 'pw_click', {});
    await db.beginDispatched(t.id, 'first');
    await db.markAction(t.id, 'first', 'unknown');
    expect(await db.beginDispatched(t.id, 'next')).toBe(false);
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
    const task = await db.createTask(conv, 13, '回答');
    const answers = await Promise.allSettled([
      db.completeWithAnswer(task.id, 'B'),
      db.completeWithAnswer(task.id, 'B'),
    ]);
    expect(answers.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(await db.getTask(task.id)).toMatchObject({ status: 'completed' });
    expect((await db.listMessages(conv)).map((m) => m.text)).toEqual(['B']);
    const other = await db.createTask(conv, 13, '第二次');
    await db.updateTask(other.id, { status: 'stopped' });
    await expect(db.completeWithAnswer(other.id, '迟到')).rejects.toThrow();
    await db.recordModelCall(other.id, { elapsedMs: 30, inputTokens: 42, responseId: 'rsp' });
    expect(await db.listModelCalls(other.id)).toMatchObject([
      { elapsedMs: 30, inputTokens: 42, responseId: 'rsp' },
    ]);
    expect(await db.listMessages(conv)).toHaveLength(1);
  });

  it('recovers possibly delivered actions as unknown and never dispatches an old reservation', async () => {
    const task = await db.createTask(conv, 8, '报名');
    await db.reserveAction(task.id, 'a', 'submit', {});
    await db.reserveAction(task.id, 'b', 'read', {});
    await db.beginDispatched(task.id, 'a');
    const second = await db.createTask(conv, 9, '未提交');
    await db.close();
    db = new HistoryStore(name);
    const recovered = await db.recoverInterruptedTasks();
    expect(recovered.find((t) => t.id === task.id)).toMatchObject({
      status: 'uncertain',
      detail: expect.stringContaining('submit (a)'),
    });
    expect(recovered.find((t) => t.id === second.id)?.status).toBe('paused');
    expect((await db.listActions(task.id)).map((a) => a.status).sort()).toEqual(['rejected', 'unknown']);
    expect(await db.beginDispatched(task.id, 'a')).toBe(false);
    expect(await db.recoverInterruptedTasks()).toEqual([]);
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
