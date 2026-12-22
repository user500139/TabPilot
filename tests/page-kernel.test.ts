import { afterEach, expect, it, vi } from 'vitest';
import { bindTab, observe } from '../extension/browser/document';
import { pageKernel } from '../extension/browser/page';
import { runPageOperation } from '../extension/browser/kernel';
import { intent, verifyApproval } from '../extension/browser/kernel/approval';
import { commitsAt } from '../extension/browser/kernel/intent';
import { redactValues } from '../extension/browser/kernel/privacy';

const origin = 'https://fixture.invalid';
afterEach(() => vi.unstubAllGlobals());

it('installs one isolated bundle per bind and keeps reads on the live main frame', async () => {
  const executeScript = vi.fn(async ({ files, args }) => {
    const data = files ? null : args[0] === 'bind' ? { origin } : { text: 'fixture' };
    return [{ frameId: 0, documentId: 'doc', result: { ok: true, data } }];
  });
  vi.stubGlobal('chrome', { tabs: { get: async () => ({ url: origin }) }, scripting: { executeScript } });
  const binding = await bindTab(42);
  await observe(binding);
  await observe(binding);
  const calls = executeScript.mock.calls.map(([details]) => details);
  expect(calls.map(d => d.files ?? d.args[0])).toEqual([['page-kernel.js'], 'bind', 'observe', 'observe']);
  for (const call of calls) {
    expect(call.world).toBe('ISOLATED');
    expect(call.target).toEqual({ tabId: 42, frameIds: [0] });
  }
  expect(calls[2].args).toEqual(['observe', binding.marker, { __expectedOrigin: origin }, null]);
});

it('fails closed after a navigation and identifies cross-origin changes even when the kernel is missing', async () => {
  vi.stubGlobal('location', new URL(origin));
  const execute = () => pageKernel('execute', 'marker', { __expectedOrigin: origin }, null);
  expect(await execute()).toMatchObject({ ok: false, code: 'stale_document' });
  vi.stubGlobal('location', new URL('https://other.invalid'));
  expect(await execute()).toMatchObject({ ok: false, code: 'origin_changed' });
  const kernel = vi.fn();
  vi.stubGlobal('__tabPilotKernelV1', kernel);
  expect(await execute()).toMatchObject({ ok: false, code: 'origin_changed' });
  expect(kernel).not.toHaveBeenCalled();
});

it('checks the isolated marker and document attribute before a read preflight, without scanning the DOM', async () => {
  vi.stubGlobal('location', new URL(origin));
  vi.stubGlobal('document', { documentElement: { getAttribute: () => 'current' } });
  vi.stubGlobal('__tabPilotBrowser', { marker: 'current', epoch: 0 });
  for (const key of ['innerWidth', 'innerHeight', 'scrollX', 'scrollY']) vi.stubGlobal(key, 0);
  const check = (marker: string) => runPageOperation('check', marker, { action: 'dom_observe' }, null);
  expect(await check('old')).toMatchObject({ ok: false, code: 'stale_document' });
  expect(await check('current')).toEqual({ ok: true, data: { confirmation: null } });
  vi.stubGlobal('document', { documentElement: { getAttribute: () => null } });
  expect(await check('current')).toMatchObject({ ok: false, code: 'stale_document' });
});

it('recognizes explicit Chinese commands even on links and preserves navigation labels', () => {
  for (const label of ['删除商品', '确认收货', '发送验证码', '重 新 发 送 短 信（30 秒）', '提交审批', '发布文章',
    '保存设置', '清空购物车', '批量删除商品', '确认签收', '发送通知']) {
    expect(intent(label, true), label).toBe('commit');
    expect(intent(label), label).toBe('commit');
  }
  for (const label of ['发送记录', '查看删除历史', '查看删除记录', '已发送 (2)', '发送验证码记录', '支付流水',
    '支付流量统计', '提交审批记录', '购买记录', '确认收货说明', '删除记录']) {
    expect(intent(label), label).toBeUndefined();
    if (label !== '删除记录') expect(intent(label, true), label).toBeUndefined();
  }
  expect(intent('删除记录', true)).toBe('commit');
  expect(intent('删除这条评论', true)).toBe('commit');
  expect(commitsAt(new URL('/items?action=删除记录', origin))).toBe(true);
  expect(commitsAt(new URL('/items?action=发送记录', origin))).toBe(false);
});

it('keeps lookup views distinct from commands and verifies hidden submission identity', () => {
  expect(intent('查看发送记录', true)).toBeUndefined();
  expect(intent('搜\u200b索')).toBe('lookup');
  expect(intent('发送邮件', true)).toBe('commit');
  const target = {} as HTMLElement;
  const submission = { target, submitter: target, form: null, snapshot: 'destination-A' };
  const prepared = { confirmation: '发送', submission };
  expect(() => verifyApproval(prepared, '发送', submission)).not.toThrow();
  for (const prior of [undefined, { ...submission, snapshot: 'destination-B' }, { ...submission, target: {} as HTMLElement }])
    expect(() => verifyApproval(prepared, '发送', prior)).toThrow(expect.objectContaining({ code: 'confirmation' }));
  expect(() => verifyApproval(prepared, '保存', submission)).toThrow(expect.objectContaining({ code: 'confirmation' }));
});

it('masks overlapping values on original UTF-16 offsets before clipping visible text', () => {
  vi.stubGlobal('location', new URL(origin));
  const { masked, display, safe, publicUrl } = redactValues(new Set(['testABC', 'ABC-🔏-suffix', 'testABC-🔏']));
  const text = '开始 testABC-🔏-suffix 结束';
  expect(masked(text)).toHaveLength(text.length);
  expect(safe(text)).toBe('开始 [已隐藏] 结束');
  expect(display(masked(text).slice(text.indexOf('suffix')))).toBe('[已隐藏] 结束');
  expect(publicUrl('/testABC-🔏-suffix')).toBe('');
  expect(publicUrl('/lookup?ticket=sample')).toBe('');
  expect(publicUrl('/lookup?q=sample#tab')).toBe(origin + '/lookup?q=sample');
});

it('retains simple hash routes without publishing private fragments', () => {
  vi.stubGlobal('location', new URL(origin));
  const { publicUrl } = redactValues(new Set(['mirrored']));
  for (const path of ['#/orders', '#/account/settings', '#/order-list/'])
    expect(publicUrl('/' + path)).toBe(origin + '/' + path);
  for (const path of ['#tab', '#/auth/code', '#/token/secret', '#/mirrored', '#/orders?q=yes',
    '#/orders/1234', '#/login#code', '#/foo%2Fbar', '#/sk-abcdefghijkl'])
    expect(publicUrl('/' + path)).toBe(origin + '/');
});

it.each([
  ['Client_Secret = fake-inline-789', 'Client_Secret = [已隐藏]'],
  ['API key:\nfake-clipped-123\n后续结果', 'API key:\n[已隐藏]\n后续结果'],
  ['密码：fake-value', '密码：[已隐藏]'],
  ['授权状态：启用', '授权状态：启用'],
])('applies the full label grammar to %j', (source, expected) => {
  const { safe } = redactValues(new Set());
  expect(safe(source)).toBe(expected);
});
