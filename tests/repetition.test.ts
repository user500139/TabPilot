import { describe, expect, it } from 'vitest';
import { RepetitionDetector } from '../extension/agent/repetition';
import type { PageObservation } from '../extension/browser/page';

const page = (text: string, filter = '', selected = false): PageObservation => ({
  pageVisit: 0, url: 'https://test.invalid/topic', origin: 'https://test.invalid', title: 'Topic',
  text, viewport: { width: 600, height: 400 }, truncated: false,
  controls: [
    { ref: 'tab', label: '消费者组', role: 'tab', disabled: false, selected },
    { ref: 'query', label: '筛选', role: 'textbox', disabled: false, value: filter },
  ],
});

describe('same operation and observable progress', () => {
  it('groups a resolved click across snapshots and executors, and separates destinations and query inputs', () => {
    const detector = new RepetitionDetector();
    const before = page('详情');
    const key = detector.operation('detail', 'dom_click', { ref: 'tab' }, before).key;
    for (const tool of ['pw_click', 'cdp_click'])
      expect(detector.operation('detail', tool, { snapshot: 'fresh', x: 11, y: 99 }, before, { ref: 'tab' }).key).toBe(key);
    expect(detector.operation('detail', 'dom_click', { ref: 'tab' }, page('详情', 'other')).key).not.toBe(key);
    expect(detector.operation('detail', 'dom_click', { ref: 'other' }, before).key).not.toBe(key);
    expect(detector.operation('next', 'dom_click', { ref: 'tab' }, before).key).not.toBe(key);
  });

  it('keeps a missed expectation across unrelated updates and clears a block on late evidence', () => {
    const detector = new RepetitionDetector();
    const before = page('消费者组\n监控 1');
    const op = detector.operation('detail', 'dom_click', { ref: 'tab' }, before);
    for (let n = 1; n <= 3; n++) {
      const after = page('消费者组\n监控 ' + (n + 1));
      expect(detector.afterWrite(op, before, after, n === 2 ? 'observed' : 'timed_out',
        n === 2 ? [] : ['消费者组'])).toMatchObject({ count: n, blocked: n === 3 });
      expect(detector.observe('detail', after)).toEqual([]);
    }
    expect(detector.progressBlock(op.key)).toBeTruthy();
    expect(detector.activeBlockReasons).toEqual([expect.stringMatching(/dom_click.*消费者组.*3 次/)]);
    expect(detector.expectations(op, [])).toEqual(['消费者组']);
    expect(detector.observe('detail', page('消费者组\n消费者组列表'))).toEqual(['消费者组']);
    expect(detector.progressBlock(op.key)).toBeUndefined();
    expect(detector.activeBlockReasons).toEqual([]);
    expect(detector.pending(op.key)).toBe(false);
  });

  it('only reports unresolved limits from the current page and independent tools', () => {
    const detector = new RepetitionDetector();
    const before = page('详情');
    const op = detector.operation('detail', 'dom_click', { ref: 'tab' }, before);
    for (let n = 1; n <= 3; n++) {
      detector.afterWrite(op, before, before, 'timed_out', ['结果'], n);
      detector.failure('screen', 'stale', '变化', '截图时页面变化', 'detail');
      detector.failure('history', 'missing', '未找到', '未找到历史消息');
    }
    expect(detector.activeBlockReasons).toHaveLength(3);
    detector.observe('detail', page('结果'));
    expect(detector.activeBlockReasons).toEqual([
      expect.stringContaining('截图时页面变化'), expect.stringContaining('未找到历史消息'),
    ]);
    detector.observe('other', page('新页面'));
    expect(detector.activeBlockReasons).toEqual([expect.stringContaining('未找到历史消息')]);
    detector.succeeded('history');
    expect(detector.hasBlock).toBe(false);
  });

  it('recognizes a tab selection and keeps background changes out of the target check', () => {
    const detector = new RepetitionDetector();
    const before = page('详情');
    const op = detector.operation('detail', 'dom_click', { ref: 'tab' }, before);
    detector.afterWrite(op, before, before, 'timed_out', ['列表']);
    expect(detector.afterWrite(op, before, page('详情', '', true), 'timed_out', ['列表']))
      .toMatchObject({ outcome: 'progress' });
    expect(detector.pending(op.key)).toBe(false);
  });

  it('treats nearby points on an opaque surface as a warning and separates distant points', () => {
    const detector = new RepetitionDetector();
    const before = page('画布');
    const at = (x: number) => detector.operation('detail', 'cdp_click', { snapshot: String(x), x, y: 1 }, before,
      { ref: 'canvas', uncertain: true, point: { x, y: 1 } });
    const op = at(100);
    expect(at(102).key).toBe(op.key);
    expect(at(130).key).not.toBe(op.key);
    for (let n = 0; n < 3; n++) detector.afterWrite(op, before, before, 'timed_out', ['图例']);
    expect(detector.progressBlock(op.key)).toBeUndefined();
    expect(detector.afterWrite(op, before, before, 'observed', [])).toMatchObject({ warning: true });
  });

  it('warns on recurring reads within the window and allows unrelated or productive reads', () => {
    const detector = new RepetitionDetector();
    expect(detector.unchangedRead(1, 'detail', page('等待')).count).toBe(1);
    expect(detector.unchangedRead(4, 'detail', page('等待')).count).toBe(2);
    expect(detector.unchangedRead(7, 'detail', page('加载完毕')).count).toBe(1);
    expect(detector.unchangedRead(10, 'detail', page('等待')).count).toBe(3);
    expect(detector.unchangedRead(31, 'detail', page('等待')).count).toBe(1);
    expect(detector.hasBlock).toBe(false);
  });
});

it('recognizes repeated round trips across fresh refs but distinguishes changed results, rows and new goals', () => {
  const detector = new RepetitionDetector();
  const visit = (name: string, n: number) => ({
    ...page(name), pageVisit: n, controls: [{ ...page(name).controls[0]!, ref: 'new-' + n }],
  });
  const hop = (n: number, item = 'A') => detector.navigation(
    visit(n % 2 ? '列表' : item, n), visit(n % 2 ? item : '列表', n + 1));
  expect([1,2,3,4,5,6].map(n => hop(n))).toEqual([1,1,1,2,2,3]);
  detector.resetRoutes();
  expect(hop(7)).toBe(1);
  expect(hop(8)).toBe(1);
  expect(hop(9, 'B')).toBe(1);
  expect(detector.navigation(page('列表'), page('A'), { ref: '1', rowHint: 'C' })).toBe(1);
});
