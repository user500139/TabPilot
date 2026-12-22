import { beforeEach, expect, it, vi } from 'vitest';
import { respondWith, reopen } from './pi-harness';
import { PiTurn } from '../extension/agent/turn';
import { executeSessionTool } from '../extension/agent/session-tools';
import { Outcomes } from '../extension/agent/outcomes';
import { historyStore as db } from '../extension/history';
import { readResultRange } from '../extension/history/result-range';
import { readOperations } from '../extension/history/operations';
import { tokenCount } from '../host/src/tool-result';

const transport = vi.hoisted(() => ({ execute: vi.fn(), observe: vi.fn() }));
vi.mock('../extension/browser', async original => ({
  ...await original<typeof import('../extension/browser')>(),
  prepareAction: async () => ({ confirmation: null }),
  observe: transport.observe,
  executeAction: transport.execute,
  releaseBrowser: async () => {},
}));

const binding = { tabId: 21, documentId: 'doc', origin: 'https://example.org', marker: 'fixture' };
const range = { messageId: '', observationId: 1, step: 0, section: 'controls', offset: 55, limit: 8 };

beforeEach(() => {
  transport.observe.mockReset();
  transport.execute.mockReset();
});

it('keeps a verified fill on a 61-control page short without echoing the submitted text', async () => {
  const controls = Array.from({ length: 61 }, (_, i) => ({
    ref: 'r-' + String(i).padStart(24, '0'), role: 'button', disabled: false, label: '条目' + i,
  }));
  const ref = 'r-5f6819eaf9defa771c9bb4ae';
  const field = { ref, label: '字段', role: 'textbox', disabled: false, value: '原始值' };
  const before = { title: '表单', url: binding.origin + '/', text: '页面', controls: [field, ...controls.slice(1)] };
  const value = '输入示例';
  const after = { ...before, controls: [{ ...field, value, focused: true, selection: { start: 4, end: 4 } }, ...controls.slice(1)] };
  transport.observe.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
  transport.execute.mockResolvedValueOnce({ summary: '读取', data: before })
    .mockResolvedValueOnce({ summary: '已核验', data: { dispatched: true, verified: true, mode: 'replace' } });
  const run = await db.startRun((await db.createConversation()).id, '填写表单');
  const replies = [
    { id: 'show', name: 'dom_observe' },
    { id: 'set', name: 'dom_fill', args: { ref, value, mode: 'replace', waitForText: [] } },
    { text: '已填写' },
  ];
  let result = '';
  const model = respondWith(async ({ input }) => {
    result = input.at(-1).content;
    return replies.shift();
  });
  await new PiTurn(run, binding, model, () => {}).drive();
  expect(JSON.parse(result)).toMatchObject({ pageOmitted: true, data: {
    observationId: 2, dispatched: true, pageChanged: true, action: { verified: true },
    observation: { field: { ref, label: '字段', valueMatchesRequest: true, selection: { start: 4, end: 4 } } },
  } });
  expect(result).not.toContain(value);
  expect(tokenCount(result)).toBeLessThanOrEqual(105);
  expect(await db.observation(run.id, 'set')).toEqual(after);
});

it('recovers a dense observation across the model boundary, a field write and a host restart', async () => {
  const controls = Array.from({ length: 110 }, (_, i) => ({
    ref: 'r-' + String(i).padStart(24, '0'), role: 'textbox', disabled: false, label: '字段' + i + '用途说明'.repeat(16),
    value: i === 55 ? '中间字段独有标识' : '无关内容'.repeat(70),
  }));
  const before = { title: '表单', url: binding.origin + '/', text: '当前页面', controls, truncated: false };
  const after = structuredClone(before);
  after.controls[0].value = '新值';
  const linked = structuredClone(after);
  linked.controls[1].value = '联动结果';
  linked.text = '请继续选择';
  transport.observe.mockResolvedValueOnce(before).mockResolvedValueOnce(after).mockResolvedValueOnce(linked);
  transport.execute.mockResolvedValueOnce({ summary: '读取', data: before })
    .mockResolvedValue({ summary: '已核验', data: { dispatched: true, verified: true } });
  const run = await db.startRun((await db.createConversation()).id, '填写表单');
  const fill = (id: string, value: string) => ({
    id, name: 'dom_fill', args: { ref: controls[0].ref, value, mode: 'replace', waitForText: [] },
  });
  const replies: unknown[] = [
    { id: 'obs', name: 'dom_observe' },
    fill('write', '新值'),
    { id: 'recall', name: 'read_observation', args: { observationId: 1 } },
    { id: 'part', name: 'read_result_range', args: range },
    fill('linked', '再修改'),
    { text: '已核实' },
  ];
  const received: any[] = [];
  const model = respondWith(async ({ input }) => {
    const last = input.at(-1);
    if (last?.role === 'toolResult') received.push(JSON.parse(last.content));
    return replies.shift();
  });
  await new PiTurn(run, binding, model, () => {}).drive();
  const [obs, write, recall, part, change] = received;
  for (const result of [obs, recall]) {
    expect(result.resultTruncated).toBe(true);
    expect(result.recovery.observationId).toBe(1);
    expect(result.ranges[0].offset).toBeLessThan(55);
    expect(result.ranges[0].end).toBeGreaterThan(55);
    expect(JSON.stringify(result)).not.toContain('中间字段独有标识');
  }
  expect(write).toMatchObject({ pageOmitted: true, data: {
    observationId: 2, dispatched: true, action: { verified: true },
    observation: { field: { ref: controls[0].ref, valueMatchesRequest: true } },
  } });
  expect(write.page).toBeUndefined();
  expect(JSON.stringify(write)).not.toContain('新值');
  expect(tokenCount(JSON.stringify(write))).toBeLessThan(150);
  expect(part.data.items[0]).toEqual(controls[55]);
  expect(part.data.nextOffset).toBe(55 + part.data.items.length);
  expect(change.page.text).toBe('请继续选择');
  expect(change.page.controls[1].value).toBe('联动结果');
  expect(await db.observation(run.id, 'write')).toEqual(after);
  const recovered = [];
  do {
    const chunk = await readResultRange(db, run, { ...range, offset: recovered.length });
    if (!('items' in chunk) || !chunk.items.length) throw new Error('failed to advance over controls');
    recovered.push(...chunk.items);
    if (chunk.nextOffset === null) break;
    expect(chunk.nextOffset).toBe(recovered.length);
  } while (recovered.length < controls.length);
  expect(recovered).toEqual(controls);

  reopen();
  const [message] = await db.listMessages(run.conversationId);
  const next = await db.startRun(run.conversationId, '补读记录');
  const prior = { messageId: message.id, step: 2 };
  replies.push({ id: 'all', name: 'read_operations', args: prior },
    { id: 'more', name: 'read_result_range', args: { ...range, ...prior, observationId: 0 } },
    { text: '已读取' });
  await new PiTurn(next, undefined, model, () => {}).drive();
  expect(received.at(-2).resultTruncated).toBe(true);
  expect(received.at(-2).recovery).toMatchObject(prior);
  expect(received.at(-1).data.items[0]).toEqual(controls[55]);
  expect(transport.execute).toHaveBeenCalledTimes(3);
});

it('pages an oversized single record, a table and a reading without crossing conversation boundaries', async () => {
  const pi = reopen();
  const run = await db.startRun((await db.createConversation()).id, '检查记录');
  const controls = [{ label: '文档😀'.repeat(3000) }];
  const rows = Array.from({ length: 110 }, (_, i) => ({ index: i + 5, cells: ['数据' + i] }));
  const page = { url: binding.origin, controls, tables: [{ rows }] };
  for (const [index, tool] of ['dom_observe', 'dom_scan'].entries()) {
    await db.reserveAction(run.id, tool, tool, {}, index + 3);
    await db.beginDispatched(run.id, tool);
    await db.markAction(run.id, tool, 'succeeded', index ? {} : { observationId: 1 });
    pi.manager(run.id).appendMessage({
      role: 'toolResult', toolName: tool, toolCallId: tool, timestamp: Date.now(), isError: false,
      content: [{ type: 'text', text: JSON.stringify(index ? { data: { rows } } : { page }) }],
      details: { runId: run.id },
    });
  }
  await expect(readResultRange(db, run, { ...range, offset: 0 })).rejects.toThrow('controls[0]');
  let offset: number | null = 0;
  let text = '';
  while (offset !== null) {
    const part = await readResultRange(db, run, { ...range, section: 'controls[0]', offset, limit: 2000 });
    if (!('text' in part)) throw new Error('expected text');
    expect(part.text.isWellFormed()).toBe(true);
    text += part.text;
    offset = part.nextOffset;
  }
  expect(JSON.parse(text)).toEqual(controls[0]);
  for (const args of [{ ...range, section: 'tables[0].rows' }, { ...range, observationId: 0, step: 4, section: 'rows' }]) {
    const part = await readResultRange(db, run, args);
    expect(part).toMatchObject({ total: 110, items: rows.slice(55, 63), nextOffset: 63 });
  }
  const [message] = await db.listMessages(run.conversationId);
  const other = await db.startRun((await db.createConversation()).id, '另一对话');
  await expect(readResultRange(db, other, { ...range, messageId: message.id, observationId: 0, step: 1 })).rejects.toThrow();
  await expect(readResultRange(db, other, { ...range, messageId: message.id, observationId: 0, section: 'text' })).rejects.toThrow();
});

it('exposes all history hits, marks neighbors and rejects oversize requests without silently dropping ids', async () => {
  const run = await db.startRun((await db.createConversation()).id, '关键词0');
  for (let i = 1; i < 25; i++)
    await db.appendMessage(run.conversationId, { role: 'user', runId: run.id, text: '关键词' + i });
  const call = (name: string, args: Record<string, unknown>) => executeSessionTool({
    type: 'tool', name, args, id: 'history', round: 1, revision: 0,
  }, { run, outcomes: new Outcomes(run), note() {}, check() {}, rememberUrls() {} });
  const ids: string[] = [];
  for (const offset of [0, 8, 16, 24]) {
    const { data } = await call('search_history', { query: '关键词', offset });
    expect(data).toMatchObject({ offset, total: 25, nextOffset: offset === 24 ? null : offset + 8 });
    ids.push(...data.matches.map(m => m.id));
  }
  expect(new Set(ids).size).toBe(25);
  const requested = ids.filter((_, i) => i % 2 === 1).slice(0, 11);
  await expect(call('read_history', { message_ids: requested })).rejects.toThrow('10');
  await expect(db.readHistory(run.conversationId, requested, 1)).rejects.toThrow('10');
  const { data } = await call('read_history', { message_ids: [requested[0], requested[10], 'missing'] });
  expect(data.results).toEqual([{ id: requested[0], status: 'found' }, { id: requested[10], status: 'found' },
    { id: 'missing', status: 'missing' }]);
  expect(data.messages.filter(m => m.source === 'neighbor')).toHaveLength(4);
  expect(data.messages.filter(m => m.source === 'requested')).toHaveLength(2);
  expect(JSON.stringify(data)).not.toMatch(/runId|conversationId/);
});

it('keeps dispatch, browser status and a model judgment separate, including its evidence in a later turn', async () => {
  const cid = (await db.createConversation()).id;
  const first = await db.startRun(cid, '提交');
  await db.reserveAction(first.id, 'post', 'cdp_download', {});
  await db.beginDispatched(first.id, 'post', 'a'.repeat(64));
  await db.markAction(first.id, 'post', 'succeeded', {
    dispatched: true, browserStatus: 'canceled', verified: false, observationStatus: 'timed_out',
  });
  await db.finishWithReply(first.id, '尚未确认', { status: 'completed' });
  const second = await db.startRun(cid, '再核对');
  await db.reserveAction(second.id, 'shot', 'cdp_screenshot', {}, 1);
  await db.beginDispatched(second.id, 'shot');
  await db.markAction(second.id, 'shot', 'succeeded', { screenshotMode: 'masked' });
  await db.recordAssessment(cid, first.id, 'post', { outcome: 'unknown', runId: second.id, observedBy: 'shot' });
  await db.reserveAction(second.id, 'note', 'record_outcome', {}, 2);
  await db.beginDispatched(second.id, 'note');
  await db.markAction(second.id, 'note', 'succeeded', { actionId: 'A1', outcome: 'unknown' });
  await db.finishWithReply(second.id, '信息不足', { status: 'completed' });
  reopen();
  const [request, , followUp] = await db.listMessages(cid);
  const next = await db.startRun(cid, '刚才结果是什么');
  const prior = await readOperations(db, next, request.id, 1);
  expect(prior).toMatchObject({ status: 'completed', action: { status: 'succeeded', dispatched: true,
    browserStatus: 'canceled', verified: false, observationStatus: 'timed_out',
    assessment: { source: 'model', outcome: 'unknown' },
    evidence: { messageId: followUp.id, step: 1, tool: 'cdp_screenshot', screenshotMode: 'masked' },
  } });
  expect(await readOperations(db, next, followUp.id, 2)).toMatchObject({ action: {
    recordedAssessment: { source: 'model', outcome: 'unknown', actionId: 'A1' },
  } });
  expect(JSON.stringify(prior)).not.toMatch(/runId|callId|fingerprint/);
});
