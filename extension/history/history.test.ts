import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { native, reopen } from '../../tests/pi-harness';
import { HistoryStore, historyStore as db } from './index';
const key = 'a'.repeat(64);
const otherKey = 'b'.repeat(64);

describe('Pi JSONL history', () => {
  let conv: string;
  beforeEach(async () => {
    conv = (await db.createConversation()).id;
  });

  it('scopes Chinese and identifier lookup and neighboring messages across restart', async () => {
    const run = await db.startRun(conv, '排除商品 A，因为到货时间超过周五。');
    const [m] = await db.listMessages(conv);
    await db.finishWithReply(run.id, '好的', {status:'completed'}, { sku: 'ZX-601' });
    const other = (await db.createConversation()).id;
    await db.startRun(other,'到货 周五，隔壁会话');
    const [privateMsg] = await db.listMessages(other);
    reopen();
    expect((await db.searchHistory(conv, '周五 到货'))[0].id).toBe(m.id);
    expect((await db.searchHistory(conv, 'zx-601'))[0].snippet).toContain('ZX-601');
    expect(await db.readHistory(conv, [privateMsg.id], 1)).toEqual([]);
    expect((await db.readHistory(conv,[m.id],1)).map(x=>x.text)).toEqual([run.input,'好的']);
  });

  it('starts one live run and its user message atomically across panels without claiming a tab', async () => {
    const other = new HistoryStore();
    other.connect(native);
    const starts = await Promise.allSettled([db.startRun(conv, '查询'), other.startRun(conv, '冲突')]);
    expect(starts.filter(s => s.status === 'fulfilled')).toHaveLength(1);
    const runs = await db.listRuns(conv);
    expect(runs).toHaveLength(1);
    expect(runs[0].tabId).toBeUndefined();
    expect(await db.listMessages(conv)).toMatchObject([{ runId: runs[0].id, text: runs[0].input, role: 'user' }]);
    await db.updateRun(runs[0].id, { status: 'awaiting_confirmation' }, 'running');
    await expect(other.startRun(conv, '新一轮')).rejects.toThrow('对话');
    await expect(db.startRun('missing', '无主消息')).rejects.toThrow('无效的对话编号');
    await expect(db.listRuns('missing')).rejects.toThrow();
    await db.updateRun(runs[0].id, { status: 'paused' });
    await other.startRun(conv, '新一轮');
    await expect(db.updateRun(runs[0].id, { status: 'running' })).rejects.toThrow('状态');
    expect((await db.listMessages(conv)).map(m => m.seq)).toEqual([1, 2]);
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
    await db.reserveAction(run.id, 'plan', 'update_plan', {});
    await db.beginDispatched(run.id, 'plan');
    await db.markAction(run.id, 'plan', 'succeeded');
    await expect(db.recordAssessment(conv, prior.id, 'post', { ...assessment, observedBy: 'plan' })).rejects.toThrow('观察');
    await db.reserveAction(run.id, 'recall', 'read_observation', {});
    await db.beginDispatched(run.id, 'recall');
    await db.markAction(run.id, 'recall', 'succeeded', { observationId: 1 });
    await expect(db.recordAssessment(conv, prior.id, 'post', { ...assessment, observedBy: 'recall' })).rejects.toThrow('观察');
    await db.reserveAction(run.id, 'read', 'dom_observe', {});
    await db.beginDispatched(run.id, 'read');
    await expect(record()).rejects.toThrow('观察');
    await db.markAction(run.id, 'read', 'succeeded', { observationId: 1 });
    await expect(db.recordAssessment(conv, other.id, 'post', assessment)).rejects.toThrow('同一对话');
    await expect(db.recordAssessment(conv, prior.id, 'post', { ...assessment, runId: other.id })).rejects.toThrow('同一对话');
    await expect(db.recordAssessment(conv, run.id, 'read', assessment)).rejects.toThrow('已派发');
    await record();
    const recent = await db.recentSubmissions(conv);
    expect(recent).toMatchObject([{ assessment, status: 'unknown', result: { summary: '结果未确认' } }]);
    expect(JSON.stringify(recent)).not.toMatch(/原始参数|隐藏字段/);
    expect(await db.getRun(prior.id)).toMatchObject({ status: 'uncertain' });
    expect(await db.hasPriorSubmission(run.id, key)).toBe(true);
    await db.finishWithReply(run.id, '已核实', {status: 'completed'});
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
    await db.markAction(later.id, 'read', 'succeeded', { observationId: 1 });
    await expect(db.recordAssessment(conv, source.id, 'send', {
      runId: later.id, observedBy: 'read', outcome: 'confirmed',
    })).rejects.toThrow('原网站');
    expect((await db.recentSubmissions(conv))[0].assessment).toBeUndefined();
  });

  it('only verifies exact same-origin links from successful browser receipts in this conversation', async () => {
    const history = reopen();
    const origin = 'https://catalog.invalid';
    const siteKey = createHash('sha256').update(origin).digest('hex');
    const source = await db.startRun(conv, '查商品');
    await db.updateRun(source.id, { tabId: 7, siteKey });
    const target = origin + '/detail?item=1';
    const outside = 'https://other.invalid/related';
    const note = origin + '/note';
    const route = origin + '/#/orders';
    const denied = [outside, origin + '/#/token', origin + '/#/login?code=demo', origin + '/?token=fixture', origin + '/#fragment', 'javascript:void(0)'];
    const receipt = async (id: string, tool: string, urls: string[], failed = false) => {
      await db.reserveAction(source.id, id, tool, {});
      await db.beginDispatched(source.id, id);
      await db.markAction(source.id, id, failed ? 'failed' : 'succeeded', { observationId: 1 });
      const historicalPage = { url: origin + '/list', text: note, links: urls.map(url => ['详情', url]) };
      history.manager(source.id).appendMessage({
        role: 'toolResult', toolName: tool, toolCallId: id, timestamp: Date.now(), isError: failed,
        content: [{ type: 'text', text: JSON.stringify({historicalPage}) }],
        details: { runId: source.id },
      });
    };
    await receipt('ok', 'dom_observe', [target, route, ...denied]);
    await receipt('bad', 'dom_click', [origin + '/failed'], true);
    await receipt('generated', 'update_plan', [origin + '/generated']);
    await db.finishWithReply(source.id, note, {status:'completed'});
    const next = await db.startRun(conv, '继续');
    await db.updateRun(next.id, { tabId: 8, siteKey });
    expect(await db.hasObservedUrl(next.id, target)).toBe(true);
    expect(await db.hasObservedUrl(next.id, route)).toBe(true);
    for (const url of [...denied, target + '2', note, origin + '/failed', origin + '/generated'])
      expect(await db.hasObservedUrl(next.id, url)).toBe(false);
    const foreign = await db.startRun((await db.createConversation()).id, '其他对话');
    await db.updateRun(foreign.id, { tabId: 9, siteKey });
    expect(await db.hasObservedUrl(foreign.id, target)).toBe(false);
    await db.finishWithReply(next.id, '好的', {status:'completed'});
    const differentSite = await db.startRun(conv, '同一对话，另一个网站');
    const otherSite = createHash('sha256').update(new URL(outside).origin).digest('hex');
    await db.updateRun(differentSite.id, { tabId: 8, siteKey: otherSite });
    expect(await db.hasObservedUrl(differentSite.id, target)).toBe(false);
    expect(await db.hasObservedUrl(differentSite.id, outside)).toBe(false);
  });

  it('recovers a known outcome without undoing the anti-replay guard', async () => {
    const run = await db.startRun(conv, '提交');
    await db.reserveAction(run.id, 'before', 'dom_observe', {});
    await db.beginDispatched(run.id, 'before');
    await db.markAction(run.id, 'before', 'succeeded', { observationId: 1 });
    await db.reserveAction(run.id, 'post', 'dom_click', {});
    await db.beginDispatched(run.id, 'post', key);
    await db.markAction(run.id, 'post', 'succeeded', { observationId: 2 });
    await expect(db.recordAssessment(conv, run.id, 'post',
      { runId: run.id, observedBy: 'before', outcome: 'confirmed' })).rejects.toThrow('观察');
    await db.recordAssessment(conv, run.id, 'post', { runId: run.id, observedBy: 'post', outcome: 'failed' });
    reopen();
    expect(await db.listRuns(conv)).toMatchObject([{ status: 'paused' }]);
    const next = await db.startRun(conv, '继续');
    expect(await db.hasPriorSubmission(next.id, key)).toBe(true);
  });

  it('never appends delayed steering to a different conversation or a closed run', async () => {
    const run = await db.startRun(conv, '打开草稿');
    const other = await db.createConversation();
    const message = { role: 'user', text: '只查看', runId: run.id } as const;
    await expect(db.appendMessage(other.id, message)).rejects.toThrow('重新发送');
    await db.updateRun(run.id, { status: 'stopped' });
    await expect(db.appendMessage(conv, message)).rejects.toThrow('重新发送');
    expect(await db.listMessages(other.id)).toEqual([]);
    expect(await db.listMessages(conv)).toHaveLength(1);
  });

  it('atomically writes exactly one final answer and does not finalize a cancelled task', async () => {
    const task = await db.startRun(conv, '回答');
    const answers = await Promise.allSettled([
      db.finishWithReply(task.id, 'B', {status: 'completed'}),
      db.finishWithReply(task.id, 'B', {status: 'completed'}),
    ]);
    expect(answers.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(await db.getRun(task.id)).toMatchObject({ status: 'completed' });
    expect((await db.listMessages(conv)).map((m) => m.text)).toEqual(['回答', 'B']);
    const other = await db.startRun(conv, '第二次');
    await db.updateRun(other.id, { status: 'stopped' });
    await expect(db.finishWithReply(other.id, '迟到', {status: 'completed'})).rejects.toThrow();
    expect((await db.listMessages(conv)).map(m => m.text)).toEqual(['回答', 'B', '第二次']);
  });

  it('recovers possibly delivered actions as unknown and never dispatches an old reservation', async () => {
    const task = await db.startRun(conv, '报名');
    await db.reserveAction(task.id, 'a', 'submit', {});
    await db.reserveAction(task.id, 'b', 'read', {});
    await db.beginDispatched(task.id, 'a');
    const second = await db.startRun((await db.createConversation()).id, '未提交');
    reopen();
    const recovered = [...await db.listRuns(conv), ...await db.listRuns(second.conversationId)];
    expect(recovered.find((t) => t.id === task.id)).toMatchObject({
      status: 'uncertain',
      detail: expect.stringContaining('submit (a)'),
    });
    expect(recovered.find((t) => t.id === second.id)?.status).toBe('paused');
    expect((await db.listActions(task.id)).map((a) => a.status).sort()).toEqual(['rejected', 'unknown']);
    expect(await db.beginDispatched(task.id, 'a')).toBe(false);
    reopen();
    expect(await db.listRuns(conv)).toEqual(recovered.slice(0,1));
  });

});
