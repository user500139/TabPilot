import { expect, it } from 'vitest';
import { ExecutionContext } from '../extension/agent/execution-context';
import type { PageObservation } from '../extension/browser';

const state = () => ({
  history: '原对话', user: '核对清单前三项', trace: [] as string[], page: '',
  outcomes: '[]', plan: [] as string[], progress: '', list: '', remaining: 45,
});
const page = (text: string) => ({
  text, title: '清单', url: 'https://shop.invalid/', controls: [
    { href: 'https://shop.invalid/two', ref: 'private-ref', label: '第二项' },
  ],
} as PageObservation);
const output = (id: string) => [
  { type: 'reasoning', id: 'rs_' + id, encrypted_content: 'opaque' },
  { type: 'function_call', call_id: id, name: 'dom_observe', arguments: '{}' },
];

it('appends complete exchanges, changed observations and steering without duplicating the page', () => {
  const ctx = new ExecutionContext(), s = state();
  const first = ctx.input(s);
  ctx.exchange('a', output('a'), '查询成功');
  s.page = '红茶、绿茶、白茶';
  ctx.observe(page(s.page));
  const second = ctx.input(s);
  ctx.exchange('b', output('b'), '未改变');
  s.user += '\n用户追加说明\n只核对前两项';
  const third = ctx.input(s);
  expect(second.slice(0, first.length)).toEqual(first);
  expect(third.slice(0, second.length)).toEqual(second);
  expect(third.slice(1, 4)).toEqual([...output('a'), { type: 'function_call_output', call_id: 'a', output: '查询成功' }]);
  expect(JSON.stringify(third).split(s.page)).toHaveLength(2);
  expect(third.at(-1)).toMatchObject({ content: expect.stringContaining('只核对前两项') });
  ctx.exchange('b', output('b'), '重复');
  expect(JSON.stringify(ctx.input(s)).match(/"call_id":"b"/g)).toHaveLength(2);
});

it.each(['tokens', 'bytes', 'images'])('compacts by %s with intact pairs, task state and run-local evidence', trigger => {
  const ctx = new ExecutionContext(), s = state();
  ctx.input(s);
  ctx.observe(page('首项、次项、末项'));
  ctx.observe(page('中途的独立结果'));
  ctx.observe(page('当前页'));
  s.page = '当前页';
  s.user += '\n追加指令';
  s.list = '有序清单';
  s.outcomes = 'A1 已派发';
  s.plan = ['核对第三项'];
  s.progress = '已核对第二项';
  s.trace.push('第一步失败');
  for (let n = 1; n <= 4; n++)
    ctx.exchange(String(n), output(String(n)), trigger === 'bytes' ? '茶'.repeat(14000) : '正常',
      trigger === 'images' ? 'data:image/png;base64,test' + n : undefined);
  if (trigger === 'tokens') ctx.usage(33_000);
  const input = ctx.input(s), body = JSON.stringify(input);
  for (const word of ['已压缩', '追加指令', '首项、次项、末项', '核对第三项', '有序清单', '已核对第二项',
    '第一步失败', 'A1 已派发', '当前页', '原对话']) expect(body).toContain(word);
  expect(body).not.toContain('rs_1');
  expect(body).toContain('rs_4');
  if (trigger === 'images') {
    expect(body).not.toContain('base64,test1');
    expect(body).toContain('base64,test4');
  }
  const ids = (type: string) => input.filter(i => i.type === type).map(i => i.call_id);
  expect(ids('function_call')).toEqual(ids('function_call_output'));
  expect(ctx.read(2).text).toBe('中途的独立结果');
  expect(JSON.stringify(ctx.read(2))).not.toContain('private-ref');
  expect(() => new ExecutionContext().read(2)).toThrow();
});
