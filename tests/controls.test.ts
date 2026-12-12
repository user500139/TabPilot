import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRun } from '../extension/agent/run';
import { HistoryStore, historyStore as db } from '../extension/history';
import type { NativeClient } from '../extension/native';
import type { Binding } from '../extension/browser';
import * as writes from '../extension/browser/write-observation';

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

  it.each(['edit_blocked', 'edit_unverified', 'unknown_result'])(
    'pauses on %s during filling without retrying, sending or claiming submission', async (code) => {
      transport.prepare.mockResolvedValue({ confirmation: null });
      transport.execute.mockRejectedValue(Object.assign(new Error('正文无法核对'), { code }));
      const calls = [toolCall('write', 'dom_fill', { ref: 'editor', value: '私密草稿', mode: 'append' }), submit('send')];
      const { run, task } = await start(async () => calls.shift(), '回复邮件');
      await run.step();
      await run.step();
      expect(transport.execute).toHaveBeenCalledTimes(1);
      const saved = await db.getTask(task.id);
      expect(saved?.status).toBe('paused');
      expect(saved?.detail).toContain('未执行发送或提交');
      expect(saved?.detail).not.toContain('动作已发出');
      const actions = await db.listActions(task.id);
      expect(actions).toMatchObject([{ tool: 'dom_fill', status: code === 'edit_blocked' ? 'failed' : 'unknown' }]);
      expect(JSON.stringify(actions)).not.toContain('私密草稿');
    },
  );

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

  it('keeps the named entry and its row action in a large page observation', async () => {
    const name = 'demo_archive_delete_v2_topic';
    const controls = [
      ...Array.from({ length: 95 }, (_, i) => ({
        label: '更多', role: 'button', disabled: false, ref: 'other-' + i, rowHint: 'x'.repeat(160),
      })),
      { label: name, role: 'clickable', disabled: false, ref: 'topic-name' },
      { label: '详情', role: 'clickable', disabled: false, ref: 'topic-detail', rowHint: name + ' · 已启用' },
    ];
    transport.observe.mockResolvedValue({ text: name, controls });
    let prompt = '';
    const { run } = await start(async ({ input }) => {
      prompt = input[0]?.content ?? '';
      return answer('已找到主题');
    }, '查看 ' + name + ' 的消费组');
    await run.step();
    expect(prompt).toContain('topic-name');
    expect(prompt).toContain('topic-detail');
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
    expect(await db.getTask(task.id)).toMatchObject({
      status: 'paused', detail: expect.stringMatching(/第 3 轮.*dom_click.*covered.*被遮挡.*失败 3 次/),
    });
    const reply = (await db.listMessages(task.conversationId)).at(-1)?.text;
    expect(reply).toContain('列表仍被遮挡');
    expect(reply).toContain('失败 3 次');
    expect(reply).not.toContain('最近一次失败');
  });

  it('reports the blocked click separately from a later screenshot failure', async ({ onTestFinished }) => {
    const page = {
      pageVisit: 0, url: 'http://localhost/', origin: 'http://localhost', title: '列表',
      text: '列表', viewport: { width: 800, height: 600 }, truncated: false,
      controls: [{ ref: 'q', role: 'textbox', label: '筛选', value: 'private-form-value', disabled: false }],
    };
    const wait = vi.spyOn(writes, 'observeAfterWrite').mockResolvedValue({
      observation: page, status: 'timed_out', evidence: [],
    });
    onTestFinished(() => wait.mockRestore());
    transport.observe.mockResolvedValue(page);
    transport.prepare.mockImplementation(async (_binding, name) => ({
      confirmation: null, clickTarget: name === 'cdp_click' ? { ref: 'target', label: '详情' } : undefined,
    }));
    transport.execute.mockImplementation(async (_binding, name) => {
      if (name === 'cdp_screenshot') throw new Error('截图时页面变化');
      return { summary: '已执行', data: page };
    });
    let round = 0;
    const { run, task } = await start(async () => {
      const id = String(++round);
      if ([5, 10, 15].includes(round)) return toolCall(id, 'cdp_click', {
        snapshot: 'private-snapshot-' + id, x: 100, y: 120, waitForText: ['private-expected-text'],
      });
      if (round === 21) return toolCall(id, 'cdp_screenshot');
      if (round === 22) return toolCall(id, 'report_partial_result', { answer: '已打开列表，未能进入详情。' });
      return toolCall(id, 'dom_observe');
    }, '检查详情');
    for (let i = 0; i < 22; i++) await run.step();
    expect(wait).toHaveBeenCalledTimes(3);
    const detail = (await db.getTask(task.id))?.detail;
    expect(detail).toMatch(/第 15 轮.*cdp_click.*详情.*3 次.*未观察到预期结果/);
    expect(detail).not.toContain('截图');
    const reply = (await db.listMessages(task.conversationId)).at(-1)?.text;
    expect(reply).toContain(detail);
    expect(reply).toContain('已打开列表，未能进入详情。');
    expect(reply).toMatch(/最近一次失败\n第 21 轮失败（累计 1 次）.*cdp_screenshot.*截图时页面变化/);
    expect(reply).not.toContain('private-');
  });

  it('omits an earlier click limit once a delayed result resolves it', async ({ onTestFinished }) => {
    const page = {
      url: 'http://localhost/', origin: 'http://localhost', title: '列表', text: '列表',
      viewport: { width: 800, height: 600 }, truncated: false, controls: [],
    };
    const wait = vi.spyOn(writes, 'observeAfterWrite').mockResolvedValue({
      observation: page, status: 'timed_out', evidence: [],
    });
    onTestFinished(() => wait.mockRestore());
    transport.observe.mockResolvedValue(page);
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockImplementation(async (_binding, name) => {
      if (name === 'cdp_screenshot') throw new Error('截图时页面变化');
      return { summary: '已执行', data: { ...page, text: '列表\n详情已加载' } };
    });
    const calls = [
      ...[1, 2, 3].map(n => toolCall(String(n), 'dom_click', { ref: 'details', waitForText: ['详情已加载'] })),
      toolCall('4', 'dom_observe'),
      ...[5, 6, 7, 8].map(n => toolCall(String(n), 'cdp_screenshot')),
    ];
    const { run, task } = await start(async () => calls.shift(), '检查详情');
    for (let i = 0; i < 8; i++) await run.step();
    const reply = (await db.listMessages(task.conversationId)).at(-1)?.text;
    expect(reply).toMatch(/第 7 轮.*cdp_screenshot.*失败 3 次/);
    expect(reply).not.toMatch(/第 3 轮|未达预期累计 3 次|3 次未观察到预期结果/);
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
