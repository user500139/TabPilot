import { respondWith, reopen, native } from './pi-harness';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PiTurn } from '../extension/agent/turn';
import { HistoryStore, historyStore as db } from '../extension/history';
import { isActivationTool, isWriteTool, type Binding } from '../extension/browser';
import * as writes from '../extension/browser/write-observation';
import * as screenshots from '../extension/browser/screenshots';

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
  id, name,
  args: {
    ...(isWriteTool(name) && { waitForText: [] }),
    ...(isActivationTool(name) &&
      { externalEffect: false, confirmBeforeAction: false }),
    ...args,
  },
});
const submit = (id: string) => toolCall(id, 'dom_click', { ref: 'submit' });
const answer = (text: string) => ({ text });
async function start(model: (params: { input: { content?: string }[]; tools: { name: string }[] }) => Promise<unknown>, goal = '提交报名，提交前给我确认', preferences = {}) {
  const conversation = await db.createConversation('任务控制测试');
  const task = await db.startRun(conversation.id, goal);
  await db.updateRun(task.id, { tabId: binding.tabId });
  respondWith(model);
  return { task, run: new PiTurn(task, binding, native, () => {}, preferences) };
}

// Keep the worker and the original journal alive. Restarting the host here
// would hide a leaked dispatch lock by recovering the previous action.
async function claimSameTab(conversationId: string) {
  const next = await db.startRun(conversationId, '继续');
  await db.updateRun(next.id, { tabId: binding.tabId });
  await db.reserveAction(next.id, 'check', 'dom_observe', {});
  expect(await db.beginDispatched(next.id, 'check')).toBe(true);
  await db.markAction(next.id, 'check', 'succeeded');
  return next;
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
      const saved = await db.getRun(task.id);
      expect(saved?.status).toBe('paused');
      expect(saved?.detail).toContain('未执行发送或提交');
      expect(saved?.detail).not.toContain('动作已发出');
      const actions = await db.listActions(task.id);
      expect(actions).toMatchObject([{ tool: 'dom_fill', status: code === 'edit_blocked' ? 'failed' : 'unknown', result: { code } }]);
      expect(JSON.stringify(actions)).not.toContain('私密草稿');
    },
  );

  it('rejects invalid model calls and replays a duplicate without another page operation', async () => {
    transport.prepare.mockResolvedValue({ confirmation: null });
    const invalid = toolCall('invalid', 'dom_fill', { bad: true });
    const unknown = toolCall('unknown', 'undeclared');
    const calls = [invalid, unknown, submit('shared'), submit('shared'), answer('已完成')];
    const { run, task } = await start(async () => calls.shift());
    for (let i = 0; i < 5; i++) await run.step();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(await db.listActions(task.id)).toMatchObject([{ callId: 'shared', status: 'succeeded' }]);
  });

  it.each([true, false])('replays the entire prior receipt, including isError=%s', async failure => {
    const page = { url: binding.origin + '/list', text: '唯一可回读的记录', controls: [] };
    transport.prepare.mockResolvedValue({ confirmation: null });
    if (failure) transport.execute.mockRejectedValue(new Error('读取失败'));
    else transport.execute.mockResolvedValue({ summary: '已观察', data: page });
    const read = toolCall('shared', 'dom_observe');
    const calls = [read, read, answer('结束')];
    const { run, task } = await start(async () => calls.shift());
    await run.drive();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    const history = reopen();
    history.listRuns(task.conversationId);
    const receipts = history.manager(task.id).getEntries().flatMap(e =>
      e.type === 'message' && e.message.role === 'toolResult' ? [e.message] : []);
    expect(receipts.map(m => m.isError)).toEqual([failure, failure]);
    expect(receipts[1].content).toEqual(receipts[0].content);
    if (!failure) expect(await db.observation(task.id, 'shared')).toEqual(page);
  });

  it('keeps a safe return URL from this run and hides coordinate tools until capture', async () => {
    const list = binding.origin + '/list';
    const page = { url: list, text: '目录', controls: [] };
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValueOnce({ data: page, summary: '已观察' })
      .mockResolvedValue({ data: { dispatched: true }, summary: '已执行' });
    transport.observe.mockResolvedValue({ ...page, url: binding.origin + '/detail' });
    const choices = [toolCall('read', 'dom_observe'), toolCall('click', 'dom_click', { ref: 'detail' }),
      toolCall('back', 'dom_navigate', { url: list }), answer('返回目录')];
    const offered: string[][] = [];
    const { task, run } = await start(async ({ tools }) => {
      offered.push(tools.map(t => t.name));
      return choices.shift();
    });
    await run.drive();
    expect(offered[1]).toContain('dom_click');
    expect(offered[1]).not.toContain('dom_reveal');
    expect(offered[1]).not.toContain('cdp_click');
    expect(offered[1]).not.toContain('cdp_move_slider');
    expect((await db.listActions(task.id)).at(-1)).toMatchObject({ callId: 'back', status: 'succeeded' });
  });

  it('rejects a fabricated candidate and accepts fields from the same earlier scan row', async () => {
    const rows = [
      { label: '红杯', value: '¥19', url: binding.origin + '/red' },
      { label: '蓝杯', value: '¥89', url: binding.origin + '/blue' },
    ];
    transport.observe.mockResolvedValue({ rows, text: '红杯\n蓝杯', controls: [] });
    const third = { label: '绿杯', value: '¥39', url: binding.origin + '/green' };
    const list = (id: string, item: object) => toolCall(id, 'record_result_list', { items: [item] });
    const calls = [
      list('bad', { ...rows[1], label: rows[0].label }), list('partial', { ...rows[0], value: '¥1' }),
      list('prior', third), list('now', rows[0]), answer('核实完毕'),
    ];
    const { task, run } = await start(async () => calls.shift());
    await db.reserveAction(task.id, 'batch', 'dom_scan', {});
    await db.beginDispatched(task.id, 'batch');
    await db.markAction(task.id, 'batch', 'succeeded');
    const read = vi.spyOn(db, 'reading').mockResolvedValue({ rows: [{ cells: Object.values(third) }] });
    try {
      await run.drive();
      expect((await db.listActions(task.id)).slice(1).map(a => a.status))
        .toEqual(['failed', 'failed', 'succeeded', 'succeeded']);
      expect(read).toHaveBeenCalledWith(task.id, 'batch');
      expect((await db.listMessages(task.conversationId)).filter(m => m.role === 'tool').map(m => m.data))
        .toEqual([[third], [rows[0]]]);
    } finally { read.mockRestore(); }
  });

  it('cannot mark a canceled download confirmed using the cancellation itself', async () => {
    transport.execute.mockResolvedValue({
      summary: '浏览器报告下载取消或中断', data: { dispatched: true, status: 'canceled', verified: false },
    });
    const calls = [toolCall('download', 'cdp_download', { ref: 'file' }),
      toolCall('contradiction', 'record_outcome', { actionId: 'A1', outcome: 'confirmed' }),
      toolCall('record', 'record_outcome', { actionId: 'A1', outcome: 'failed' }), answer('下载已取消')];
    const { run, task } = await start(async () => calls.shift());
    expect((await run.step()).awaiting).toBe(true);
    await run.confirm('download', true);
    await run.drive();
    expect(await db.listActions(task.id)).toMatchObject([
      { assessment: { outcome: 'failed' }, result: { browserStatus: 'canceled', verified: false } },
      { status: 'failed', result: { summary: expect.stringContaining('不能登记成功') } },
      { status: 'succeeded', result: { outcome: 'failed' } },
    ]);
    const next = await db.startRun(task.conversationId, '再次核对');
    await db.reserveAction(next.id, 'later', 'dom_observe', {});
    await db.beginDispatched(next.id, 'later');
    await db.markAction(next.id, 'later', 'succeeded', { observationId: 1 });
    await expect(db.recordAssessment(task.conversationId, task.id, 'download', {
      runId: next.id, observedBy: 'later', outcome: 'confirmed',
    })).rejects.toThrow('不能登记成功');
    expect((await db.listActions(task.id))[0].assessment?.outcome).toBe('failed');
  });

  it('stops a model that keeps requesting tools once the inference budget is exhausted', async () => {
    let count = 0;
    const closing: string[][] = [];
    const { task, run } = await start(async ({ tools }) => {
      if (++count >= 99) closing.push(tools.map(t => t.name).sort());
      // An uncooperative provider can still return a tool outside the allowlist.
      return toolCall('search-' + count, 'search_history', { offset: 0, query: '成本' });
    });
    await run.drive();
    expect(count).toBe(100);
    expect(closing).toEqual([['report_partial_result', 'update_plan'], ['report_partial_result']]);
    expect(await db.getRun(task.id)).toMatchObject({
      status: 'paused',
      detail: expect.stringContaining('100'),
    });
    const replies = (await db.listMessages(task.conversationId)).filter((m) => m.role === 'assistant');
    expect(replies).toHaveLength(0); // The budget is a runtime notice, never an invented assistant reply.
    expect(await db.listActions(task.id)).toHaveLength(98);
  });

  it('does not charge a long confirmation wait to either side of the same Pi turn', async () => {
    const reply = [submit('review'), answer('操作结束')];
    const { run, task } = await start(async () => reply.shift());
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await run.step()).awaiting).toBe(true);
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await run.confirm('review', true);
      await run.drive();
      expect(transport.execute).toHaveBeenCalledOnce();
      expect((await db.getRun(task.id)).status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues beyond 100 requests when new page contents earn a larger allowance', async () => {
    let round = 0;
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockImplementation(async (_binding, _name, { offset }) => ({
      summary: '已读取',
      data: { offset, nextOffset: offset + 10, text: '章节 ' + offset },
    }));
    const task = await db.startRun((await db.createConversation()).id, '读取全部章节');
    const notes: string[] = [];
    const model = respondWith(async () => {
      if (++round === 102) return answer('已核实全部章节');
      // Only the last few calls gather new evidence.
      if (round < 87) return toolCall('lookup-' + round, 'search_history', { offset: 0, query: '章节' });
      return toolCall('read-' + round, 'dom_read', {
        kind: 'page', source: '', offset: (round - 87) * 10,
      });
    });
    const run = new PiTurn(task, binding, model, event => {
      if (event.type === 'budget') notes.push(event.detail);
    });
    await run.drive();
    expect(notes[0]).toContain('80%');
    expect(notes[1]).toContain('150 次');
    expect(round).toBe(102);
    expect((await db.getRun(task.id)).status).toBe('completed');
  });

  it('remembers a failed click and its target after a later tool result is appended', async () => {
    const covered = { text: '任务', controls: [{ ref: 'submit', label: '目标按钮', blocked: true }] };
    transport.observe.mockResolvedValue(covered);
    transport.prepare.mockRejectedValueOnce(Object.assign(new Error('控件中心被遮挡'), { code: 'needs_observation' }));
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValue({ data: covered, summary: '已观察' });
    const decisions = [
      submit('click'),
      toolCall('observe', 'dom_observe'),
      answer('控件被遮挡'),
    ];
    const prompts: string[] = [];
    const { run } = await start(async ({ input }) => {
      prompts.push(input.map(m => m.content).join('\n'));
      return decisions.shift();
    });
    for (let i = 0; i < 3; i++) await run.step();
    expect(prompts[2]).toMatch(/第 1 轮失败.*dom_click.*目标按钮.*submit.*控件中心被遮挡/);
    expect(transport.execute).toHaveBeenCalledTimes(1);
  });

  it('returns a rejected link to the model and explains the previous turn without opening the page', async () => {
    transport.observe.mockResolvedValue({ text: '商品乙', controls: [{ ref: 'link', label: '下载详情', role: 'link' }] });
    transport.prepare.mockRejectedValueOnce(Object.assign(new Error('下载链接不可激活'), { code: 'unsupported_link' }));
    const partial = '列表里有商品乙，未查到详情。';
    const choices = [
      toolCall('list', 'record_result_list', { items: [{ label: '商品乙', value: '', url: '' }] }),
      toolCall('key', 'cdp_key', { ref: 'link', key: 'Enter' }),
      toolCall('reply', 'report_partial_result', { answer: partial }),
    ];
    const { task, run } = await start(async () => choices.shift(), '查看商品乙详情');
    for (let i = 0; i < 3; i++) await run.step();
    expect((await db.getRun(task.id))?.status).toBe('paused');
    const messages = await db.listMessages(task.conversationId);
    expect(messages.find(m => m.role === 'assistant')?.text).toBe(partial);
    expect(messages.find(m => m.role === 'tool')?.text).toContain('候选');
    const next = await db.startRun(task.conversationId, '刚才为什么停了？');
    const request = vi.fn(async (_request: { input: { role: string; content: string }[] }) =>
      answer('下载链接的按键操作被拦截了。'));
    const followUp = new PiTurn(next, undefined, respondWith(request), () => {});
    await followUp.step();
    const prompt = JSON.stringify(request.mock.calls);
    for (const fact of ['cdp_key', 'Enter', '下载详情', '下载链接不可激活', '执行已暂停'])
      expect(prompt).toContain(fact);
    expect(prompt).not.toContain('工具请求失败，参数或执行状态无效');
    expect(prompt.split(partial)).toHaveLength(2);
    expect(request.mock.calls[0][0].input.filter(m => m.role === 'user').map(m => m.content))
      .toEqual(['查看商品乙详情', '刚才为什么停了？']);
    expect(transport.execute).not.toHaveBeenCalled();
    expect(transport.observe).toHaveBeenCalledTimes(1);
  });

  it('offers only reads for a candidate tab and rejects a blind scroll without binding it', async () => {
    const target = { ...binding, bind: vi.fn(async () => binding) };
    const first = await db.startRun((await db.createConversation()).id, '继续往下查');
    const requests: { input: { content: string }[]; tools: { name: string }[] }[] = [];
    const model = respondWith(async request => {
      requests.push(request);
      return requests.length === 1
        ? toolCall('blind', 'dom_scroll', { axis: 'y', target: 'document', delta: 200 })
        : answer('先核对上一轮记录');
    });
    await new PiTurn(first, target, model, () => {}).drive();
    const names = requests[0].tools.map(tool => tool.name);
    expect(names).toContain('dom_observe');
    expect(names.filter(isWriteTool)).toEqual([]);
    expect(requests[1].input.at(-1)?.content).toContain('dom_scroll');
    expect(target.bind).not.toHaveBeenCalled();
    expect(transport.prepare).not.toHaveBeenCalled();
    expect(transport.execute).not.toHaveBeenCalled();
    const next = await db.startRun(first.conversationId, '刚才为什么没滚？');
    await new PiTurn(next, undefined, model, () => {}).drive();
    expect(requests[2].tools.some(tool => /^(dom|pw|cdp)_/.test(tool.name))).toBe(false);
  });

  it('rejects a scroll target absent from the latest observation before browser dispatch', async () => {
    const old = 's-' + 'a'.repeat(24);
    const current = 's-' + 'b'.repeat(24);
    transport.observe.mockResolvedValue({ text: '组件', controls: [], scrollAreas: [{ target: current }] });
    const choices = [toolCall('old', 'dom_scroll', { axis: 'y', target: old, delta: 200 }), answer('目标已变化')];
    const { task, run } = await start(async () => choices.shift(), '继续查看');
    await run.drive();
    expect(await db.listActions(task.id)).toMatchObject([
      { tool: 'dom_scroll', status: 'failed', result: { code: 'needs_observation' } },
    ]);
    expect(transport.prepare).not.toHaveBeenCalled();
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it('retains the previous page after restart and navigates by verified URL with a new binding', async () => {
    const target = { ...binding, bind: async () => binding };
    const href = binding.origin + '/detail?id=3';
    const catalog = {
      url: binding.origin + '/list', text: '第三件',
      controls: [{ label: '第三件', href, ref: 'r-old-handle', value: 'old-field-value' }],
    };
    const nextPage = { url: binding.origin + '/other', text: '其他页面', controls: [] };
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValueOnce({ data: catalog, summary: '已观察' })
      .mockResolvedValueOnce({ data: nextPage, summary: '已观察' })
      .mockResolvedValueOnce({ summary: '已跳转' });
    transport.observe.mockResolvedValue({ ...nextPage, url: href, text: '详情' });
    const first = await db.startRun((await db.createConversation()).id, '查商品');
    const choices = [toolCall('list', 'dom_observe'), answer('第三件已找到')];
    const initial = new PiTurn(first, target, respondWith(async () => choices.shift()), () => {});
    await initial.step();
    await initial.step();
    reopen();
    const next = await db.startRun(first.conversationId, '打开第三件详情');
    const follow = [toolCall('bind', 'dom_observe'), toolCall('go', 'dom_navigate', { url: href }), answer('已打开')];
    const model = vi.fn(async () => follow.shift());
    const agent = new PiTurn(next, target, respondWith(model), () => {});
    expect(await db.hasObservedUrl(next.id, href)).toBe(false); // no new page lease yet
    await agent.step();
    expect(await db.hasObservedUrl(next.id, catalog.url)).toBe(true);
    expect(await db.hasObservedUrl(next.id, href + '0')).toBe(false);
    await agent.step();
    await agent.step();
    expect(await db.listActions(next.id)).toMatchObject([
      { tool: 'dom_observe', status: 'succeeded' }, { tool: 'dom_navigate', status: 'succeeded' },
    ]);
    expect(model).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(model.mock.calls[0])).toContain(href);
    expect(JSON.stringify(model.mock.calls[0])).toContain('r-old-handle');
    expect(JSON.stringify(model.mock.calls[0])).toContain('old-field-value');
    expect(transport.execute.mock.calls.map(([,name]) => name)).toEqual(['dom_observe','dom_observe','dom_navigate']);
    expect(await db.hasObservedUrl(next.id, href)).toBe(false); // closed run
  });

  it('does not authorize model-generated URLs by rereading adjacent messages or result data', async () => {
    const generated = binding.origin + '/guessed';
    const supplied = binding.origin + '/provided';
    const first = await db.startRun((await db.createConversation()).id, '之前的地址 ' + supplied);
    const reply = await db.finishWithReply(first.id, generated, {status:'completed'}, { url: generated });
    const next = await db.startRun(first.conversationId, '打开之前的地址');
    const calls = [
      toolCall('history', 'read_history', { message_ids: [reply.id] }),
      toolCall('guess', 'dom_navigate', { url: generated }),
      toolCall('user', 'dom_navigate', { url: supplied }),
      answer('已打开'),
    ];
    transport.prepare.mockResolvedValue({ confirmation: null });
    const agent = new PiTurn(next, binding, respondWith(async () => calls.shift()), () => {});
    for (let i = 0; i < 4; i++) await agent.step();
    expect(await db.listActions(next.id)).toMatchObject([
      { tool: 'read_history', status: 'succeeded' },
      { callId: 'guess', status: 'failed', result: { summary: expect.stringContaining('核对目标链接') } },
      { callId: 'user', status: 'succeeded' },
    ]);
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(transport.execute.mock.calls[0][2].url).toBe(supplied);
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
      if (input.length === 1) return toolCall('read', 'dom_observe');
      prompt = input.at(-1)?.content ?? '';
      return answer('已找到主题');
    }, '查看 ' + name + ' 的消费组');
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValue({ data: { text: name, controls }, summary: '已读取' });
    await run.step();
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
    // Pi rejects a removed tool before it can reach the adapter.
    expect((await db.listActions(task.id)).some(a => a.callId === '7')).toBe(false);
    expect(offered[6]).not.toContain('cdp_screenshot');
    expect(offered.length).toBe(8);
    expect(run.done).toBe(false);
    await run.stop();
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
    expect(await db.getRun(task.id)).toMatchObject({
      status: 'paused', detail: '执行已暂停',
    });
    const reply = (await db.listMessages(task.conversationId)).at(-1)?.text;
    expect(reply).toBe('已展开详情，列表仍被遮挡。');
  });

  it('reports the blocked click separately from a later screenshot failure', async ({ onTestFinished }) => {
    const snapshot = vi.spyOn(screenshots, 'hasSnapshot').mockReturnValue(true);
    onTestFinished(() => snapshot.mockRestore());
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
    let round = 0, context = '';
    const { run, task } = await start(async ({input}) => {
      context = JSON.stringify(input);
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
    expect(context).toMatch(/未达预期累计 3 次/);
    expect(context).toMatch(/第 21 轮失败.*cdp_screenshot.*截图时页面变化/);
    const reply = (await db.listMessages(task.conversationId)).at(-1)?.text;
    expect(reply).toBe('已打开列表，未能进入详情。');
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
    let finalInput = '';
    const { run, task } = await start(async ({input}) => {
      finalInput = JSON.stringify(input);
      return calls.shift() ?? answer('详情已加载，截图不可用');
    }, '检查详情');
    for (let i = 0; i < 8; i++) await run.step();
    expect((await db.listActions(task.id)).some(a => a.callId === '8')).toBe(false);
    expect(finalInput).toMatch(/第 7 轮.*cdp_screenshot.*失败 3 次/);
    expect(finalInput).toContain('详情已加载');
    expect(run.done).toBe(true);
    await run.stop();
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
    expect((await db.listActions(task.id)).find(a => a.callId === '4')?.status).toBe('rejected');
    expect(run.done).toBe(false);
    await run.stop();
  });

  it('applies the same permission policy when rechecking a repeated click', async () => {
    const page = { text: '详情', controls: [] };
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.observe.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
      .mockRejectedValueOnce(Object.assign(new Error('网页权限已撤回'), { code: 'permission' }));
    const choices = [submit('first'), submit('retry')];
    const { task, run } = await start(async () => choices.shift());
    await run.step();
    await run.step();
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect(await db.getRun(task.id)).toMatchObject({ status: 'paused', detail: '网页权限已撤回' });
    expect(await db.listActions(task.id)).toMatchObject([
      { callId: 'first', status: 'succeeded' },
      { callId: 'retry', status: 'failed', result: { code: 'permission' } },
    ]);
  });

  it('saves a partial answer on the last round without dispatching another browser operation', async () => {
    let calls = 0;
    const { run, task } = await start(async () => {
      const last = ++calls === 100;
      return last
        ? toolCall('round-' + calls, 'report_partial_result', { answer: '权限已核实，consumer 列表仍待核实。' })
        : toolCall('round-' + calls, 'search_history', { offset: 0, query: '权限' });
    });
    await run.drive();
    expect(calls).toBe(100);
    expect(await db.getRun(task.id)).toMatchObject({ status: 'paused' });
    const messages = await db.listMessages(task.conversationId);
    expect(messages.at(-1)?.text).toContain('权限已核实，consumer 列表仍待核实。');
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it('leaves an explicitly approved final-round submission unverified and sends it only once', async () => {
    let calls = 0;
    const { run, task } = await start(async () => {
      if (++calls === 98) return submit('last-submit');
      return toolCall('round-' + calls, 'search_history', { offset: 0, query: '报名' });
    });
    await run.drive();
    expect((await db.getRun(task.id))?.status).toBe('awaiting_confirmation');
    expect(transport.execute).not.toHaveBeenCalled();
    await run.confirm('last-submit', true);
    await run.drive();
    expect(calls).toBe(100);
    expect(transport.execute).toHaveBeenCalledTimes(1);
    expect((await db.getRun(task.id))?.status).toBe('uncertain');
    expect((await db.getRun(task.id))?.detail).toContain('提交已发出，结果待核对');
  });

  it('allows ordinary controls but requires confirmation even for a model-declared first submission', async () => {
    transport.prepare
      .mockResolvedValueOnce({ confirmation: '打开详情' })
      .mockResolvedValueOnce({ confirmation: '展开报名表' });
    const responses = [submit('detail'), submit('expand'),
      toolCall('send', 'dom_click', { ref: 'submit', externalEffect: true, confirmBeforeAction: false }),
      answer('报名已登记，回执 B-42')];
    transport.observe.mockResolvedValue({ text: '报名', controls: [] });
    const { task, run } = await start(async () => responses.shift(), '打开报名表并提交报名');
    for (let i = 0; i < 2; i++) expect((await run.step()).awaiting).toBe(false);
    transport.observe.mockResolvedValue({ text: '报名\n已登记，回执 B-42', controls: [] });
    expect((await run.step()).awaiting).toBe(true);
    expect(transport.execute).toHaveBeenCalledTimes(2);
    await run.confirm('send', true);
    expect((await run.step()).done).toBe(true);
    expect(transport.execute).toHaveBeenCalledTimes(3);
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toContain('B-42');
  });

  it('does not let the model override mandatory review or edit the request under approval', async () => {
    const { run, task } = await start(async () =>
      toolCall('always', 'dom_click', { ref: 'submit', externalEffect: true, confirmBeforeAction: false }),
      '提交报名');
    expect((await run.step()).awaiting).toBe(true);
    await expect(run.steer('直接提交')).rejects.toThrow('确认');
    await expect(run.confirm('different-call', true)).rejects.toThrow('失效');
    await run.confirm('always', false);
    expect(transport.execute).not.toHaveBeenCalled();
    expect((await db.listActions(task.id))[0].status).toBe('rejected');
  });

  it('keeps optional planning local and ends a clarification without a web action or review', async () => {
    const respond = vi.fn().mockResolvedValueOnce(toolCall('plan', 'update_plan', { steps: ['核对信息', '填写'], progress: '' }))
      .mockImplementationOnce(async ({ input }) => {
        const receipt = input.find(m => m.role === 'toolResult').content;
        expect(JSON.parse(receipt)).toMatchObject({ success: true, remaining: 2 });
        expect(receipt).not.toContain('核对信息');
        return answer('先告诉我日期好吗？');
      });
    const { run, task } = await start(respond, '帮我报名', { reviewAnswers: true });
    await run.step();
    await run.step();
    expect(respond).toHaveBeenCalledTimes(2);
    expect(transport.execute).not.toHaveBeenCalled();
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toBe('先告诉我日期好吗？');
  });

  it.each(['correct', 'timeout', 'tool', 'deadline'])('isolates the optional reviewer and keeps a usable answer on %s', async mode => {
    transport.prepare.mockResolvedValue({ confirmation: null });
    transport.execute.mockResolvedValue({ data: { text: '已发送', controls: [] }, summary: '已读取' });
    const respond = vi.fn().mockResolvedValueOnce(toolCall('observe', 'dom_observe'))
      .mockResolvedValueOnce(answer('候选答案')).mockImplementationOnce(async () => {
        if (mode === 'timeout') throw new Error('复核超时');
        if (mode === 'tool') return submit('forbidden');
        if (mode === 'deadline') vi.setSystemTime(Date.now() + 900_001);
        return answer('已核实的答案');
      });
    const { run, task } = await start(respond, '查一下记录', { reviewAnswers: true });
    await run.step();
    if (mode === 'deadline') vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await run.step();
    } finally {
      if (mode === 'deadline') vi.useRealTimers();
    }
    expect(respond).toHaveBeenCalledTimes(3);
    expect(respond.mock.calls[2][0].tools).toEqual([]);
    expect(transport.execute).toHaveBeenCalledTimes(1);
    const messages = await db.listMessages(task.conversationId);
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(messages.at(-1)?.text).toBe(mode === 'correct' ? '已核实的答案' : '候选答案');

  });

  it('discards a stale model proposal when a clarification arrives during preparation', async () => {
    const preparing = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    transport.prepare.mockImplementation(async () => {
      preparing.resolve();
      await proceed.promise;
      return { confirmation: null };
    });
    const respond = vi.fn().mockResolvedValueOnce(submit('before'))
      .mockResolvedValueOnce(answer('只讨论，不再点击。'));
    const { run, task } = await start(respond);
    const step = run.step();
    await preparing.promise;
    await run.steer('先不用点击');
    proceed.resolve();
    await step;
    await run.step();
    expect(transport.execute).not.toHaveBeenCalled();
    expect(respond.mock.calls[1][0].input.at(-1).content).toContain('先不用点击');
    expect((await db.listActions(task.id))[0].status).toBe('rejected');
    expect((await db.listMessages(task.conversationId)).map(m => m.role)).toEqual(['user','user','assistant']);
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
    expect((await db.getRun(task.id))?.status).toBe('stopped');
    expect((await db.listMessages(task.conversationId)).map((m) => m.role)).toEqual(['user']);
    expect(transport.execute).not.toHaveBeenCalled();
  });

  it('rejects a superseded action even after the journal granted dispatch', async ({ onTestFinished }) => {
    transport.prepare.mockResolvedValue({ confirmation: null });
    const granted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const claim = db.beginDispatched.bind(db);
    const gate = vi.spyOn(db, 'beginDispatched').mockImplementationOnce(async (...args) => {
      const allowed = await claim(...args);
      granted.resolve();
      await resume.promise;
      return allowed;
    });
    onTestFinished(() => gate.mockRestore());
    const choices = [submit('before'), answer('已停止操作')];
    const { run, task } = await start(async () => choices.shift());
    const step = run.step();
    await granted.promise;
    await run.steer('先别点');
    resume.resolve();
    await step;
    await run.step();
    expect(transport.execute).not.toHaveBeenCalled();
    expect(await db.listActions(task.id)).toMatchObject([{ callId: 'before', status: 'rejected' }]);
  });

  it.for(['before', 'after'])('preserves a submission when the journal disconnects %s saving success',
    async (stage, { onTestFinished }) => {
      const mark = db.markAction.bind(db);
      const lost = vi.spyOn(db, 'markAction').mockImplementationOnce(async (...args) => {
        if (stage === 'after') await mark(...args);
        throw new Error('写入回执中断');
      });
      onTestFinished(() => lost.mockRestore());
      const choices = [submit('sent'), toolCall('retry', 'dom_click', { ref: 'submit', externalEffect: true })];
      const { run, task } = await start(async () => choices.shift());
      await run.step();
      await run.confirm('sent', true);
      await run.step();
      expect(transport.execute).toHaveBeenCalledTimes(1);
      expect(await db.getRun(task.id)).toMatchObject({ status: 'uncertain' });
      expect(await db.listActions(task.id)).toMatchObject([
        { callId: 'sent', status: stage === 'before' ? 'unknown' : 'succeeded' },
      ]);
      const next = await claimSameTab(task.conversationId);
      const [submission] = await db.recentSubmissions(task.conversationId);
      expect(await db.hasPriorSubmission(next.id, submission.submissionKey!)).toBe(true);
    });

  it.for([
    { name: 'dom_observe', fails: false },
    { name: 'dom_observe', fails: true },
    { name: 'update_plan', fails: false },
    { name: 'update_plan', fails: true },
    { name: 'dom_click', fails: true },
  ])('settles a lost $name receipt and releases the tab (execution failed = $fails)',
    async ({ name, fails }, { onTestFinished }) => {
      const write = isWriteTool(name);
      const lost = vi.spyOn(db, 'markAction').mockRejectedValueOnce(new Error('记录中断'));
      onTestFinished(() => lost.mockRestore());
      if (!write) transport.prepare.mockResolvedValue({ confirmation: null });
      if (fails) transport.execute.mockRejectedValueOnce(Object.assign(new Error('回执断开'), { code: 'unknown_result' }));
      else transport.execute.mockResolvedValueOnce({ summary: '已读取', data: { text: '详情', controls: [] } });
      const args = name === 'update_plan' ? { steps: fails ? [''] : [], progress: '' }
        : write ? { ref: 'submit', externalEffect: true } : {};
      const { run, task } = await start(async () => toolCall('lost', name, args));
      await run.step();
      if (write) await run.confirm('lost', true);
      const status = write ? 'unknown' : 'failed';
      expect(lost.mock.calls[0][2]).toBe(fails ? status : 'succeeded');
      expect(await db.getRun(task.id)).toMatchObject({ status: write ? 'uncertain' : 'failed' });
      expect(await db.listActions(task.id)).toMatchObject([{ callId: 'lost', status }]);
      await claimSameTab(task.conversationId);
    });

  it('releases a lost dispatch grant without starting a browser action', async ({ onTestFinished }) => {
    const begin = db.beginDispatched.bind(db);
    const lost = vi.spyOn(db, 'beginDispatched').mockImplementationOnce(async (...args) => {
      await begin(...args);
      throw new Error('派发许可回执中断');
    });
    onTestFinished(() => lost.mockRestore());
    const { run, task } = await start(async () => submit('grant'));
    await run.step();
    await run.confirm('grant', true);
    expect(transport.execute).not.toHaveBeenCalled();
    expect(await db.listActions(task.id)).toMatchObject([{ callId: 'grant', status: 'rejected' }]);
    expect(await db.recentSubmissions(task.conversationId)).toEqual([]);
    await claimSameTab(task.conversationId);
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
    expect((await db.getRun(task.id))?.status).toBe('uncertain');
    expect(
      (await db.listMessages(task.conversationId)).filter((m) => m.role === 'assistant'),
    ).toHaveLength(0);
  });

  it('allows observation after an uncertain dispatch and rejects another submit in the same run', async () => {
    transport.execute.mockRejectedValueOnce(
      Object.assign(new Error('提交已发出，回执断开'), { code: 'unknown_result' }),
    ).mockResolvedValue({ data: { text: '暂无记录', controls: [] }, summary: '已读取' });
    transport.prepare.mockResolvedValueOnce({ confirmation: '预览', submissionKeyMaterial: 's' })
      .mockResolvedValue({ confirmation: null });
    const responses = [submit('lost'), toolCall('repeat', 'dom_click', { ref: 'submit', externalEffect: true }),
      toolCall('lookup', 'dom_observe'), answer('已尝试发送，暂未查到记录。')];
    const receipts: string[] = [];
    const { task, run } = await start(async ({ input }) => {
      receipts.push(input.at(-1)?.content ?? '');
      return responses.shift();
    });
    await run.step();
    await run.confirm('lost', true);
    for (let i = 0; i < 3; i++) await run.step();
    expect((await db.getRun(task.id))?.status).toBe('completed');
    const actions = await db.listActions(task.id);
    expect(actions.find(a => a.callId === 'lost')?.status).toBe('unknown');
    // The failed dispatch invalidated the current page. Pi rejects the
    // unavailable tool before any approval card or reservation is created.
    expect(actions.find(a => a.callId === 'repeat')).toBeUndefined();
    expect(receipts[1]).toContain('禁止重发');
    expect(receipts[2]).not.toContain('禁止重发');
    expect(transport.execute.mock.calls.map(args => args[1])).toEqual(['dom_click', 'dom_observe']);
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toBe('已尝试发送，暂未查到记录。');
  });

  it('persists an answer even when post-dispatch observation is unavailable', async () => {
    transport.execute.mockRejectedValue(Object.assign(new Error('回执断开'), { code: 'unknown_result' }));
    const responses = [submit('lost'), answer('提交状态暂时无法查明。')];
    const { task, run } = await start(async () => responses.shift());
    await run.step();
    await run.confirm('lost', true);
    await run.step();
    expect((await db.getRun(task.id))?.status).toBe('uncertain');
    expect((await db.listMessages(task.conversationId)).at(-1)).toMatchObject({
      role: 'assistant', text: '提交状态暂时无法查明。',
    });
  });

  it('stores a semantic assessment separately without appending page text to the reply', async () => {
    transport.observe.mockResolvedValueOnce({ text: '提交表单', controls: [] })
      .mockResolvedValue({ text: '报名已完成，回执 ABC-42，其他敏感信息', controls: [] });
    const responses = [submit('submit-7'),
      toolCall('verify-8', 'record_outcome', { actionId: 'A1', outcome: 'confirmed' }),
      answer('报名成功，回执 ABC-42')];
    const { task, run } = await start(async ({tools}) => {
      expect(tools.map(t => t.name)).not.toContain('finish_submission');
      return responses.shift();
    });
    expect((await run.step()).awaiting).toBe(true);
    await run.confirm('submit-7', true);
    expect((await run.step()).done).toBe(false);
    expect((await run.step()).done).toBe(true);
    expect(await db.getRun(task.id)).toMatchObject({ status: 'completed' });
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toBe('报名成功，回执 ABC-42');
    expect((await db.listActions(task.id)).find(a => a.callId === 'submit-7')).toMatchObject({
      status: 'succeeded', assessment: { runId: task.id, observedBy: 'submit-7', outcome: 'confirmed' },
    });
    expect(transport.execute).toHaveBeenCalledTimes(1);
  });

  it('honors persisted stops across independent worker connections', async () => {
    const c = await db.createConversation();
    const t = await db.startRun(c.id, '查找');
    const nextWorker = new HistoryStore();
    nextWorker.connect(native);
    await db.reserveAction(t.id, 'call', 'read', {});
    await nextWorker.updateRun(t.id, { status: 'stopped' }, 'running');
    expect(await db.beginDispatched(t.id, 'call')).toBe(false);
    await expect(db.finishWithReply(t.id, '迟到的回复', {status: 'completed'})).rejects.toThrow();
    expect((await nextWorker.listMessages(c.id)).map(m => m.role)).toEqual(['user']);
  });

  it('blocks the same submission under a new call ID and requires verification after a worker restart', async () => {
    const c = await db.createConversation();
    const t = await db.startRun(c.id, '报名');
    const key = 'a'.repeat(64);
    await db.reserveAction(t.id, 'a', 'dom_click', { fingerprint: 'one' });
    expect(await db.beginDispatched(t.id, 'a', key)).toBe(true);
    await db.markAction(t.id, 'a', 'succeeded', { summary: '点击已执行' });
    await db.reserveAction(t.id, 'b', 'pw_click', { fingerprint: 'two' });
    expect(await db.beginDispatched(t.id, 'b', key)).toBe(false);
    const secondWorker = new HistoryStore();
    secondWorker.connect(native);
    reopen();
    await secondWorker.listRuns(c.id);
    expect(await secondWorker.getRun(t.id)).toMatchObject({ status: 'uncertain' });
    expect((await secondWorker.listActions(t.id)).map((a) => a.status).sort()).toEqual([
      'rejected',
      'succeeded',
    ]);
  });
});

describe('multi-page work within one run', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    transport.prepare.mockResolvedValue({ confirmation: null });
  });

  const rows = ['杏花杯', '茉莉壶', '海棠碟'].map((label, i) => ({ label, value: '', url: 'http://localhost/' + i }));
  function view(visit: number) {
    const list = visit % 2 === 0;
    return {
      url: list ? 'http://localhost/list' : rows[0].url, pageVisit: visit, title: '目录',
      text: list ? rows.map(r => r.label).join('\n') : '杏花杯 / 仓位 720',
      rows: list ? rows : [],
      controls: [{ role: 'link', ref: 'go' + visit, label: list ? '杏花杯' : '返回清单' }],
    };
  }
  function fixture() {
    let visit = 0;
    transport.observe.mockImplementation(async () => view(visit));
    transport.execute.mockImplementation(async (_, name) => {
      if (name === 'dom_observe') return { summary: '已观察当前文档', data: view(visit) };
      visit++;
      return { summary: '已点击' };
    });
  }

  it.each([false, true])('keeps the starting list after navigation and plan updates, explicit save %s', async save => {
    fixture();
    const calls = [
      toolCall('read', 'dom_observe'),
      ...(save ? [toolCall('list', 'record_result_list', { items: rows })] : []),
      toolCall('go', 'dom_click', { ref: 'go0' }),
      toolCall('detail', 'dom_observe'),
      toolCall('plan', 'update_plan', { steps: ['查剩余两项'], progress: '第一项 720' }),
      toolCall('old', 'read_observation', { observationId: 1 }),
      answer('需要继续核对'),
    ];
    const inputs: string[] = [];
    const { run, task } = await start(async ({ input }) => {
      inputs.push(JSON.stringify(input));
      const command = calls.shift()!;
      return { ...command, usage: { input_tokens: calls.length === 2 ? 36000 : 300 } };
    }, '核对前三项');
    while (calls.length && !run.done) await run.step();
    expect(inputs.at(-3)).toContain('茉莉壶');
    expect(inputs.at(-2)).toContain('海棠碟');
    expect(inputs.at(-2)).toContain('第一项 720');
    expect(inputs.at(-1)).toContain('仓位 720');
    expect((await db.listActions(task.id)).at(-1)).toMatchObject({ tool: 'read_observation', status: 'succeeded' });
    expect(transport.execute).toHaveBeenCalledTimes(3);
  });

  it('validates a list after navigation against the original Pi observation', async () => {
    fixture();
    const calls = [
      toolCall('read', 'dom_observe'),
      toolCall('go', 'dom_click', { ref: 'go0' }),
      toolCall('list', 'record_result_list', { items: rows }),
      toolCall('bad', 'record_result_list', { items: [{ label: 'go0', value: '', url: '' }] }),
      answer('已记录'),
    ];
    const { run, task } = await start(async () => calls.shift());
    await run.drive();
    expect((await db.listActions(task.id)).slice(-2)).toMatchObject([
      { callId: 'list', status: 'succeeded' }, { callId: 'bad', status: 'failed' },
    ]);
    expect(transport.execute).toHaveBeenCalledTimes(2);
  });

  it('warns and lets the model respond after identical trips despite fresh page refs and intervening observations', async () => {
    fixture();
    let n = 0;
    const { run, task } = await start(async () => {
      const id = String(n++);
      if (n === 12) return answer('需要换一个入口。');
      return n % 2 ? toolCall(id, 'dom_click', { ref: 'go' + (n - 1) / 2 }) : toolCall(id, 'dom_observe');
    }, '核对前三项');
    for (let i = 0; i < 15 && !run.done; i++) await run.step();
    expect((await db.getRun(task.id))?.status).toBe('completed');
    expect((await db.listMessages(task.conversationId)).at(-1)?.text).toBe('需要换一个入口。');
    const clicks = (await db.listActions(task.id)).filter(a => a.tool === 'dom_click');
    expect(clicks).toHaveLength(6);
    expect(clicks[3].result?.summary).toContain('重复跳转');
  });
});
