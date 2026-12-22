import { expect, it, vi } from 'vitest';
import { respondWith, reopen } from './pi-harness';
import { PiTurn } from '../extension/agent/turn';
import { historyStore as db } from '../extension/history';
import { readOperations } from '../extension/history/operations';

const execute = vi.hoisted(() => vi.fn());
vi.mock('../extension/browser', async (original) => ({
  ...await original<typeof import('../extension/browser')>(),
  prepareAction: async () => ({ confirmation: null }),
  executeAction: execute,
  releaseBrowser: async () => {},
}));

it('keeps different states under identical text through Pi recall, review and restart', async () => {
  const binding = { tabId: 21, documentId: 'doc', origin: 'https://example.org', marker: 'test' };
  const page = (checked: boolean) => ({
    title: '详情', url: binding.origin + '/', text: 'SSO 配置', truncated: true,
    controls: [
      { label: '详情', href: binding.origin + '/detail', ref: 'live-link', value: 'private-draft' },
      { label: '配置', role: 'switch', checked, disabled: false, ref: 'live-switch', rowHint: '产品一' },
      { label: '显示', selected: true, expanded: false, blocked: true, pressed: 'mixed' },
      { label: '范围', options: [{ label: '选项', value: 'private-key', selected: true }] },
    ],
    rows: [{ label: '第一行', value: '¥123', url: binding.origin + '/detail' }],
    tables: [{ columns: ['分类', '名称'], rows: [{ index: 2, cells: ['应用', '服务甲'] }], truncated: false }],
    scrollAreas: [{ target: 'live-area', label: '明细', top: 40, max: 100, height: 60, rect: { x: 10 } }],
  });
  execute.mockResolvedValueOnce({ data: page(true), summary: '读取一次' })
    .mockResolvedValueOnce({ data: page(false), summary: '再次读取' });
  const first = await db.startRun((await db.createConversation()).id, '查配置');
  const choices = [
    { id: 'a', name: 'dom_observe' }, { id: 'b', name: 'dom_observe' },
    { id: 'c', name: 'read_observation', args: { observationId: 1 } },
    { text: '已查' }, { text: '已核实' }, { text: '先开后关' },
  ];
  const inputs: any[] = [];
  const native = respondWith(async ({ input }) => {
    inputs.push(input.filter((m: any) => m.role === 'toolResult').map((m: any) => JSON.parse(m.content)));
    return choices.shift();
  });
  const wire = vi.spyOn(native, 'request');
  const turn = new PiTurn(first, { ...binding, bind: async () => binding }, native, () => {}, { reviewAnswers: true });
  await turn.drive();
  const receipts = wire.mock.calls.filter(([method]) => method === 'pi.next')
    .map(([, params]) => params.receipt).filter(Boolean);
  expect(receipts).toHaveLength(3);
  for (const receipt of receipts) expect(receipt).not.toHaveProperty('history');
  expect(JSON.parse(receipts[0].text).page).toEqual(page(true));
  wire.mockRestore();
  expect(inputs[2][0].page).toEqual(page(true));
  const recalled = inputs[3][2].data;
  expect(recalled).toEqual(page(true));
  reopen();
  const next = await db.startRun(first.conversationId, '刚才发生了什么变化？');
  const [message] = await db.listMessages(first.conversationId);
  expect(await readOperations(db, next, message.id, 1)).toMatchObject({ historicalPage: recalled });
  await new PiTurn(next, undefined, native, () => {}).drive();
  expect(inputs).toHaveLength(6);
  for (const results of inputs.slice(4)) {
    expect(results[0].page).toEqual(recalled);
    expect(results[1].page).toEqual(page(false));
  }
  expect(execute).toHaveBeenCalledTimes(2);
  expect(await db.listActions(next.id)).toEqual([]);
});
