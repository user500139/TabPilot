import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRun } from '../extension/agent/run';
import { HistoryStore, historyStore as db } from '../extension/history';
import type { NativeClient } from '../extension/native';
import type { Binding } from '../extension/browser';

const transport = vi.hoisted(() => ({
  execute: vi.fn(),
  observe: vi.fn(),
  prepare: vi.fn(),
}));

vi.mock('../extension/browser/opened-tab', () => ({
  watchOpenedTab: () => ({ take: async () => undefined, close() {} }),
}));

vi.mock('../extension/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../extension/browser')>()),
  observe: transport.observe,
  prepareAction: transport.prepare,
  executeAction: transport.execute,
  releaseBrowser: async () => {},
}));

const binding: Binding = { tabId: 211, documentId: 'doc', origin: 'http://localhost', marker: 'proof' };
const toolCall = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  output: [{ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }],
});
const submit = (id: string) => ({
  output: [{ type: 'function_call', name: 'dom_click', call_id: id, arguments: '{"ref":"submit"}' }],
});
const answer = (text: string) => ({
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
});
async function start(model: (params: { input: { content?: string }[]; tools: { name: string }[] }) => Promise<unknown>, goal = '提交报名，提交前给我确认') {
  const conversation = await db.createConversation('任务控制测试');
  const task = await db.createTask(conversation.id, binding.tabId, goal);
  await db.appendMessage(conversation.id, { role: 'user', taskId: task.id, text: task.goal });
  const native = {
    request: async (method: string, params: { input: { content?: string }[] }) => {
      if (method !== 'model.turn') throw new Error('意外的方法 ' + method);
      return model(params);
    },
  } as NativeClient;
  return { task, run: new AgentRun(task, binding, native, () => {}) };
}

describe('agent stop, interruption and submission delivery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    transport.observe.mockResolvedValue({ text: '报名', controls: [] });
    transport.prepare.mockResolvedValue({ confirmation: '报名资料预览', submissionKeyMaterial: 'test submission' });
    transport.execute.mockResolvedValue({ summary: '已发送' });
  });

  it('rejects invalid model calls and replays a duplicate without another page operation', async () => {
    transport.prepare.mockResolvedValue({ confirmation: null });
    const invalid = {
      output: [{ type: 'function_call', name: 'dom_fill', call_id: 'invalid', arguments: '!' }],
    };
    const unknown = {
      output: [{ type: 'function_call', name: 'undeclared', call_id: 'unknown', arguments: '{}' }],
    };
    const calls = [invalid, unknown, submit('shared'), submit('shared'), answer('已完成')];
    const { run, task } = await start(async () => calls.shift());
    for (let i = 0; i < 5; i++) await run.step();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(await db.listActions(task.id)).toMatchObject([{ callId: 'shared', status: 'succeeded' }]);
  });

  it('stops a model that keeps requesting tools once the inference budget is exhausted', async () => {
    let count = 0;
    const { task, run } = await start(async () => ({
      output: [
        {
          type: 'function_call',
          name: 'search_history',
          call_id: 'search-' + ++count,
          arguments: '{"query":"成本"}',
        },
      ],
    }));
    for (let i = 0; i < 51; i++) await run.step();
    expect(count).toBe(50);
    expect(await db.getTask(task.id)).toMatchObject({
      status: 'paused',
      detail: expect.stringContaining('50'),
    });
    const replies = (await db.listMessages(task.conversationId)).filter((m) => m.role === 'assistant');
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toContain('search_history × 50');
  });

  it('remembers a failed click and its target after a later tool result replaces the replay', async () => {
    const covered = { text: '任务', controls: [{ ref: 'submit', label: '目标按钮', blocked: true }] };
    transport.observe.mockResolvedValue(covered);
    transport.prepare.mockRejectedValueOnce(Object.assign(new Error('控件中心被遮挡'), { code: 'needs_observation' }));
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValue({ data: covered, summary: '已观察' });
    const decisions = [
      submit('click'),
      { output: [{ type: 'function_call', name: 'dom_observe', call_id: 'observe', arguments: '{}' }] },
      answer('控件被遮挡'),
    ];
    const prompts: string[] = [];
    const { run } = await start(async ({ input }) => {
      prompts.push(input[0]?.content ?? '');
      return decisions.shift();
    });
    for (let i = 0; i < 3; i++) await run.step();
    expect(prompts[2]).toMatch(/第 1 轮失败.*dom_click.*目标按钮.*submit.*控件中心被遮挡/);
    expect(transport.execute).toHaveBeenCalledTimes(1);
  });

  it('blocks a fourth screenshot before preparation even with successful observations between failures', async () => {
    const page = { controls: [], text: '详情', pageVisit: 0 };
    transport.observe.mockResolvedValue(page);
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockImplementation(async (_binding, name) => {
      if (name === 'cdp_screenshot') throw Object.assign(new Error('截图时页面变化'), { code: 'needs_observation' });
      return { summary: '已观察', data: page };
    });
    const offered: string[][] = [];
    const { run, task } = await start(async ({ tools }) => {
      offered.push(tools.map(t => t.name));
      const round = offered.length;
      return toolCall(String(round), round % 2 ? 'cdp_screenshot' : 'dom_observe');
    });
    for (let i = 0; i < 7; i++) await run.step();
    expect(offered[4]).toContain('cdp_screenshot');
    expect(offered[5]).not.toContain('cdp_screenshot');
    expect(offered[5]).toContain('report_partial_result');
    expect(transport.prepare.mock.calls.filter(([, name]) => name === 'cdp_screenshot')).toHaveLength(3);
    expect(transport.execute.mock.calls.filter(([, name]) => name === 'cdp_screenshot')).toHaveLength(3);
    expect((await db.listActions(task.id)).find(a => a.callId === '7')?.status).toBe('rejected');
    expect(await db.getTask(task.id)).toMatchObject({ status: 'paused', detail: expect.stringContaining('3 次') });
  });

  it('resets on success, counts different errors separately and re-enables screenshots on a new page visit', async () => {
    transport.prepare.mockResolvedValue({ confirmation: null });
    const page = { controls: [], text: '详情', pageVisit: 0 };
    transport.observe.mockResolvedValue(page);
    const outcomes = ['变化', '变化', '成功', '变化', '其他错误', '变化', '变化'];
    transport.execute.mockImplementation(async (_binding, name) => {
      if (name === 'dom_observe') return { data: { ...page, pageVisit: 1 }, summary: '已进入新页面' };
      const outcome = outcomes.shift();
      if (outcome && outcome !== '成功') throw new Error(outcome);
      return { summary: '截图成功' };
    });
    const offered: string[][] = [];
    const { run } = await start(async ({ tools }) => {
      offered.push(tools.map(t => t.name));
      return toolCall(String(offered.length), offered.length === 8 ? 'dom_observe' : 'cdp_screenshot');
    });
    for (let i = 0; i < 9; i++) await run.step();
    for (const choices of offered.slice(0, 7)) expect(choices).toContain('cdp_screenshot');
    expect(offered[7]).not.toContain('cdp_screenshot');
    expect(offered[8]).toContain('cdp_screenshot');
    expect(transport.execute).toHaveBeenCalledTimes(9);
    await run.stop();
  });

  it('blocks only the failing target, including preparation errors, and can report partial results early', async () => {
    transport.prepare.mockImplementation(async (_binding, _tool, args) => {
      if (args.ref === 'covered') throw new Error('被遮挡');
      return { confirmation: null };
    });
    const calls = [
      ...[1, 2, 3].map(n => toolCall(String(n), 'dom_click', { ref: 'covered', waitForText: [String(n)] })),
      toolCall('4', 'dom_click', { ref: 'available' }),
      toolCall('5', 'report_partial_result', { answer: '已展开详情，列表仍被遮挡。' }),
    ];
    const { run, task } = await start(async () => calls.shift());
    for (let i = 0; i < 5; i++) await run.step();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(await db.getTask(task.id)).toMatchObject({ status: 'paused' });
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toContain('列表仍被遮挡');
  });

  it('rejects the same parameterized target even if the observation options change', async () => {
    transport.prepare.mockRejectedValue(new Error('控件被遮挡'));
    let count = 0;
    const { run, task } = await start(async () => {
      count++;
      return toolCall(String(count), 'dom_click', { waitForText: [String(count)], ref: 'same' });
    });
    for (let i = 0; i < 4; i++) await run.step();
    expect(transport.prepare).toHaveBeenCalledTimes(3);
    expect(transport.execute).not.toHaveBeenCalled();
    expect(await db.getTask(task.id)).toMatchObject({ status: 'paused' });
  });

  it('saves a partial answer on the last round without dispatching another browser operation', async () => {
    let calls = 0;
    const { run, task } = await start(async () => {
      const last = ++calls === 50;
      return { output: [{
        type: 'function_call', call_id: 'round-' + calls,
        name: last ? 'report_partial_result' : 'search_history',
        arguments: last ? '{"answer":"权限已核实，consumer 列表仍待核实。"}' : '{"query":"权限"}',
      }] };
    });
    for (let i = 0; i < 51; i++) await run.step();
    expect(calls).toBe(50);
    expect(await db.getTask(task.id)).toMatchObject({ status: 'paused' });
    const messages = await db.listMessages(task.conversationId);
    expect(messages.at(-1)?.text).toContain('权限已核实，consumer 列表仍待核实。');
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it('leaves an explicitly approved final-round submission unverified and sends it only once', async () => {
    let calls = 0;
    const { run, task } = await start(async () => {
      if (++calls === 50) return submit('last-submit');
      return { output: [{ type: 'function_call', name: 'search_history',
        call_id: 'round-' + calls, arguments: '{"query":"报名"}' }] };
    });
    for (let i = 0; i < 50; i++) await run.step();
    expect((await db.getTask(task.id))?.status).toBe('awaiting_confirmation');
    expect(transport.execute).not.toHaveBeenCalled();
    await run.confirm('last-submit', true);
    await run.step();
    expect(calls).toBe(50);
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect((await db.getTask(task.id))?.status).toBe('uncertain');
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toContain('回执仍待核实');
  });

  it('uses one conversation grant for ordinary controls and verifies automatic submission', async () => {
    transport.prepare
      .mockResolvedValueOnce({ confirmation: '打开详情' })
      .mockResolvedValueOnce({ confirmation: '展开报名表' });
    const responses = [submit('detail'), submit('expand'), submit('send'), {
      output: [{ type: 'function_call', name: 'finish_submission', call_id: 'receipt',
        arguments: JSON.stringify({ state: 'confirmed', evidence: 'E1', answer: '已报名' }) }],
    }];
    transport.observe.mockResolvedValue({ text: '报名', controls: [] });
    const { task, run } = await start(async () => responses.shift(), '打开报名表并提交报名');
    for (let i = 0; i < 2; i++) expect((await run.step()).awaiting).toBe(false);
    transport.observe.mockResolvedValue({ text: '报名\n已登记，回执 B-42', controls: [] });
    expect((await run.step()).awaiting).toBe(false);
    expect((await run.step()).done).toBe(true);
    expect(transport.execute).toHaveBeenCalledTimes(3);
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toContain('B-42');
  });

  it('ignores a late model answer after the user stops', async () => {
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<unknown>();
    const { task, run } = await start(() => {
      started.resolve();
      return late.promise;
    });
    const step = run.step();
    await started.promise;
    await run.stop();
    late.resolve(answer('迟到的成功'));
    await step;
    expect((await db.getTask(task.id))?.status).toBe('stopped');
    expect((await db.listMessages(task.conversationId)).map((m) => m.role)).toEqual(['user']);
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it('keeps in-flight submissions uncertain after stopping and never starts a later action', async () => {
    const sent = Promise.withResolvers<void>();
    const late = Promise.withResolvers<{ summary: string }>();
    transport.execute.mockImplementation(async () => {
      sent.resolve();
      return late.promise;
    });
    const { task, run } = await start(async () => submit('s-1'));
    expect((await run.step()).awaiting).toBe(true);
    const approval = run.confirm('s-1', true);
    await sent.promise;
    await run.stop();
    late.resolve({ summary: '网页收到动作' });
    await approval;
    await run.step();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect((await db.getTask(task.id))?.status).toBe('uncertain');
    expect(
      (await db.listMessages(task.conversationId)).filter((m) => m.role === 'assistant'),
    ).toHaveLength(0);
  });

  it('records an unknown browser receipt and suppresses subsequent dispatch for that task', async () => {
    transport.execute.mockRejectedValue(
      Object.assign(new Error('提交已发出，回执断开'), { code: 'unknown_result' }),
    );
    const { task, run } = await start(async () => submit('lost'));
    await run.step();
    await run.confirm('lost', true);
    await run.step();
    expect((await db.getTask(task.id))?.status).toBe('uncertain');
    expect(await db.listActions(task.id)).toMatchObject([{ callId: 'lost', status: 'unknown' }]);
    expect(transport.execute).toHaveBeenCalledTimes(1);
  });

  it('verifies a new receipt by its evidence number and saves it against the original tool call', async () => {
    transport.prepare.mockResolvedValue({
      confirmation: '确认提交',
      submissionKeyMaterial: 'target and fields',
    });
    transport.observe
      .mockResolvedValueOnce({ text: '提交表单', controls: [] })
      .mockResolvedValue({ text: '提交表单\n报名成功，回执 ABC-42', controls: [] });
    const responses = [
      submit('submit-7'),
      {
        output: [
          {
            type: 'function_call',
            name: 'finish_submission',
            call_id: 'verify-8',
            arguments: JSON.stringify({ state: 'confirmed', evidence: 'E1', answer: '报名成功' }),
          },
        ],
      },
    ];
    const { task, run } = await start(async () => responses.shift());
    expect((await run.step()).awaiting).toBe(true);
    await run.confirm('submit-7', true);
    expect((await run.step()).done).toBe(true);
    expect(await db.getTask(task.id)).toMatchObject({ status: 'completed' });
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toContain('ABC-42');
    expect(await db.listActions(task.id)).toMatchObject([
      { callId: 'submit-7', status: 'succeeded' },
      { callId: 'verify-8', status: 'succeeded' },
    ]);
    expect(transport.execute).toHaveBeenCalledTimes(1);
  });

  it('honors persisted stops across independent worker connections', async () => {
    const c = await db.createConversation();
    const t = await db.createTask(c.id, 99, '查找');
    const nextWorker = new HistoryStore();
    try {
      await db.reserveAction(t.id, 'call', 'read', {});
      await nextWorker.updateTask(t.id, { status: 'stopped' }, 'running');
      expect(await db.beginDispatched(t.id, 'call')).toBe(false);
      await expect(db.completeWithAnswer(t.id, '迟到的回复')).rejects.toThrow();
      expect(await nextWorker.listMessages(c.id)).toEqual([]);
    } finally {
      await nextWorker.close();
    }
  });

  it('blocks the same submission under a new call ID and requires verification after a worker restart', async () => {
    const c = await db.createConversation();
    const t = await db.createTask(c.id, 97, '报名');
    const key = 'a'.repeat(64);
    await db.reserveAction(t.id, 'a', 'dom_click', { fingerprint: 'one' });
    expect(await db.beginDispatched(t.id, 'a', key)).toBe(true);
    await db.markAction(t.id, 'a', 'succeeded', { summary: '点击已执行' });
    await db.reserveAction(t.id, 'b', 'pw_click', { fingerprint: 'two' });
    expect(await db.beginDispatched(t.id, 'b', key)).toBe(false);
    const secondWorker = new HistoryStore();
    try {
      await secondWorker.recoverInterruptedTasks();
      expect(await secondWorker.getTask(t.id)).toMatchObject({ status: 'uncertain' });
      expect((await secondWorker.listActions(t.id)).map((a) => a.status).sort()).toEqual([
        'rejected',
        'succeeded',
      ]);
    } finally {
      await secondWorker.close();
    }
  });
});
