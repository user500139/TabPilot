import { afterEach, expect, it, vi } from 'vitest';
import type { PageObservation } from '../extension/browser/page';
import { checkArgs } from '../extension/browser/tools';
import { conditionMet, observeAfterWrite, waitForPage } from '../extension/browser/write-observation';

const page = (text: string): PageObservation => ({
  url: 'http://localhost/', origin: 'http://localhost', title: '查询', viewport: { width: 800, height: 600 },
  controls: [], truncated: false, text,
});
const signal = () => new AbortController().signal;

afterEach(() => vi.useRealTimers());

it('never infers absence from a clipped control, omitted controls or a missing target', async () => {
  const args = { condition: 'textGone', subject: '', expected: 'Loading', timeoutMs: 0 };
  const clipped = { ...page('Ready'), truncated: true, textTruncated: false, controlsTruncated: false,
    controls: [{ ref: 'r-long', label: 'memo', role: 'textbox', value: 'x'.repeat(320), valueLength: 357,
      disabled: false, truncated: true }] };
  expect(conditionMet(args, clipped)).toBe(false);
  expect(conditionMet(args, { ...clipped, controls: [], controlsTruncated: true })).toBe(false);
  expect(conditionMet({ ...args, condition: 'hidden' }, page(''))).toBe(false);
  expect(() => checkArgs('dom_wait', { ...args, condition: 'hidden', expected: '' })).toThrow(/subject/);
  const result = await waitForPage(args, async () => clipped, () => {});
  expect(result.data.status).toBe('timed_out');
  expect(result.summary).toContain('截断');
});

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

it('uses rendered table columns and control values in post-write evidence', async () => {
  const sample = (cell: string, value: string): PageObservation => ({
    ...page('order #9'), controls: [{ ref:'r-a', label:'Order', role:'textbox', value, disabled:false }],
    tables: [{ columns:['ID','Status'], rows:[{ index:2, cells:['9', cell] }], truncated:false }],
  });
  const before = sample('pending','A'), after = sample('ready','B');
  for (const match of ['ready','B']) {
    const result = await observeAfterWrite(before, [match], async () => after, async () => 'x', signal());
    expect(result).toMatchObject({ status:'matched', evidence:[match] });
  }
});

it('waits for independent state changes without dispatching another action', async () => {
  const before = page('Loading');
  const after: PageObservation = {
    ...page('Done'), pageVisit: 2,
    controls: [{ref:'r-task',role:'checkbox',label:'Item',checked:true,disabled:false}],
    tables: [{columns:['Result'], columnIndexes:[12], rows:[{index:17,cells:['paid']}],truncated:false}],
  };
  for (const [condition,subject,expected] of [
    ['textGone','','Loading'], ['visible','Item',''], ['checked','r-task',''], ['urlChanged','',''],
    ['tableChanged','1',''], ['cell','1,17,12','paid'], ['enabled','Item',''],
  ]) {
    const args = {condition,subject,expected,timeoutMs:0};
    checkArgs('dom_wait',args);
    const result = await waitForPage(args, async () => after, () => {}, before);
    expect(result.data.status).toBe('matched');
  }
  expect(conditionMet({condition:'textGone',expected:'Loading'}, {...after,truncated:true})).toBe(false);
  expect(conditionMet({condition:'cell',subject:'1,17,1',expected:'paid'},after)).toBe(false);
  expect(() => checkArgs('dom_wait', { condition:'url', subject:'', expected:'/', timeoutMs:16000 })).toThrow();
});

it('ignores unrelated option clipping and does not treat a busy table as settled', () => {
  const prior: PageObservation = {...page('Loading'),tables:[{
    columns:['State'],rows:[{index:2,cells:['before']}],truncated:false,
  }]};
  const current: PageObservation = {
    ...page('Ready'),truncated:true,textTruncated:false,controlsTruncated:false,
    controls:[{ref:'r-long',role:'combobox',label:'List',value:'A',disabled:false,truncated:true}],
    tables:[{columns:['State'],rows:[],truncated:false,
      coverage:{scope:'rendered',renderedRows:0,indexed:false,headers:1,busy:true}}],
  };
  expect(conditionMet({condition:'tableChanged',subject:'1'},current,prior)).toBe(false);
  expect(conditionMet({condition:'textGone',expected:'Loading'},current,prior)).toBe(true);
  expect(conditionMet({condition:'hidden',subject:'Previous'},current,prior)).toBe(true);
  expect(conditionMet({condition:'value',subject:'List',expected:'A'},current,prior)).toBe(true);
});
