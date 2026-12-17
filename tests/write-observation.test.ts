import { afterEach, expect, it, vi } from 'vitest';
import type { PageObservation } from '../extension/browser/page';
import { checkArgs } from '../extension/browser/tools';
import { observeAfterWrite } from '../extension/browser/write-observation';

const page = (text: string): PageObservation => ({
  url: 'http://localhost/', origin: 'http://localhost', title: '查询', viewport: { width: 800, height: 600 },
  controls: [], truncated: false, text,
});
const signal = () => new AbortController().signal;

afterEach(() => vi.useRealTimers());

it('keeps screenshot preferences and read-only permission out of model arguments', () => {
  for (const name of ['cdp_screenshot', 'cdp_inspect_control']) {
    const args = name === 'cdp_screenshot' ? {} : { ref: 'r-test123456' };
    expect(() => checkArgs(name, args)).not.toThrow();
    for (const option of ['rawScreenshots', 'allowReadOnly', 'waitForSample'])
      expect(() => checkArgs(name, { ...args, [option]: true })).toThrow();
  }
});

it('observes a write immediately when the required waitForText is empty', async () => {
  const input = { ref: 'r-test123456', value: 'topic' };
  const args = { ...input, mode: 'replace', waitForText: [] };
  expect(() => checkArgs('dom_fill', { ...input, mode: 'replace' })).toThrow(/waitForText/);
  expect(() => checkArgs('dom_fill', { ...input, waitForText: [] })).toThrow(/mode/);
  expect(() => checkArgs('dom_click', { ref: input.ref, waitForText: [] })).toThrow(/externalEffect/);
  for (const mode of ['replace', 'append', 'insert'])
    expect(() => checkArgs('dom_fill', { ...args, mode })).not.toThrow();
  expect(() => checkArgs('dom_fill', { ...args, mode: 'html' })).toThrow();
  expect(() => checkArgs('dom_fill', { ...args, localEdit: true })).toThrow();
  expect(() => checkArgs('dom_fill', { ...args, waitForText: [] })).not.toThrow();
  expect(() => checkArgs('dom_fill', { ...args, waitForText: [''] })).toThrow();
  const revision = vi.fn();
  const result = await observeAfterWrite(page('筛选'), [], async () => page('筛选\n已更新'), revision, signal());
  expect(revision).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: 'observed', evidence: ['已更新'] });
});

it('times out even when the expected text was already visible before clicking', async () => {
  vi.useFakeTimers();
  const stale = page('目标 Topic\n上一轮查询的结果');
  const read = vi.fn(async () => stale);
  const result = observeAfterWrite(stale, ['目标 Topic'], read, async () => 'same', signal());
  await vi.advanceTimersByTimeAsync(4500);
  await expect(result).resolves.toMatchObject({ status: 'timed_out', evidence: [], observation: stale });
  expect(read).toHaveBeenCalledTimes(2);
});

it('can match a target repeated in a newly visible result row', async () => {
  const before = page('目标 Topic');
  const after = page('目标 Topic\n目标 Topic');
  const result = await observeAfterWrite(before, ['目标 Topic'], async () => after, async () => 'new', signal());
  expect(result).toMatchObject({ status: 'matched', evidence: ['目标 Topic'] });
});
