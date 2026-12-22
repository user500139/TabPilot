import { afterEach, describe, expect, it, vi } from 'vitest';
import { respondWith } from './pi-harness';
import { BrowserSession } from '../extension/agent/browser-session';
import { TurnRecovery } from '../extension/agent/recovery';
import { ToolDispatcher } from '../extension/agent/tool-dispatcher';
import { PiTurn } from '../extension/agent/turn';
import { browserTools } from '../extension/browser';
import { historyStore as db } from '../extension/history';

function page(number: number, value = 'item-' + number) {
  return {
    origin: 'https://test.invalid', url: 'https://test.invalid/catalog?page=' + number,
    title: 'Catalog', pageVisit: number, text: '', viewport: { width: 800, height: 600 }, truncated: false,
    controls: [{ ref: 'r-page-' + number, role: 'clickable', label: 'Next', disabled: false }],
    tables: [{ columns: ['Product'], rows: [{ index: 1, cells: [value] }], truncated: false }],
  };
}
const action = (name: string, round = 1, args = {}) => ({
  type: 'tool' as const, id: 'test-' + round, revision: 0, name, round, args, notices: [] as string[],
});
const scan = action('dom_scan', 1, { source: 1 });
const click = action('dom_click', 2);
const moved = { summary: '', progress: { outcome: 'navigated' as const } };
const tools = ['dom_click', 'dom_scan', 'dom_observe', 'report_partial_result'];

describe('continuing past the end of a single page', () => {
  function numbered(number: number) {
    const result = page(number);
    result.controls = ['Previous', '1', '2', '3', '4', 'Next'].map((label, index) => ({
      ref: 'r-page-' + number + '-' + index, label, disabled: false, role: 'clickable',
    }));
    return result;
  }
  function batch(number: number, end = true, count = 4) {
    return { summary: '', data: {
      cursor: 'checkpoint', reason: end ? 'scroll_end' : 'result_limit',
      recovery: end ? 'next_page' : 'continue', complete: false, progress: { rows: count, pages: 0 },
      rows: [{ cells: ['row-' + number] }], coverage: { lastPage: number, throughRow: end ? 20 : 8 },
    } };
  }
  const resume = (round: number) => action('dom_scan', round, { source: 1, mode: 'scroll', cursor: 'checkpoint' });
  const observe = (round: number) => action('dom_observe', round);
  const read = { summary: '' };
  const advance = (round: number, from) => action('dom_click', round, { ref: from.controls.at(-1).ref });

  it('retains a reset-only batch without crediting it or issuing repeated reminders', async () => {
    const policy = new TurnRecovery();
    const reset = batch(2, false, 0);
    Object.assign(reset.data, { reason: 'batch_limit', steps: 2, rows: [] });
    expect(await policy.observed(resume(2), reset, page(2), page(2))).toBe(false);
    expect(policy.reconsider(tools)).toContain('cursor');
    expect(await policy.observed(resume(3), reset, page(2), page(2))).toBe(false);
    expect(policy.reconsider(tools)).toBeUndefined();
  });

  it('keeps a safe re-observation after a rejected pager, but not after a blocked retry', async () => {
    const policy = new TurnRecovery();
    const view = numbered(1);
    await policy.observed(resume(1), batch(1), view, view);
    policy.failed(resume(2), 'unverified_pager', false);
    expect(policy.reconsider(tools)).toContain('dom_observe');
    await policy.observed(resume(3), batch(2), numbered(2), numbered(2));
    policy.failed(resume(4), 'unverified_pager', true);
    expect(policy.reconsider(tools)).toBeUndefined();
  });

  it('recognizes the numbered strip, verifies a manual transition, and renews the hint on later pages', async () => {
    const policy = new TurnRecovery();
    const first = numbered(1);
    await policy.observed(resume(1), batch(1), first, first);
    expect(policy.reconsider(tools)).toContain('dom_observe');
    await policy.observed(observe(2), read, first, first);
    policy.failed(action('dom_scan', 3, { source: 1, cursor: 'checkpoint', mode: 'both' }), undefined, false);
    await policy.observed(observe(4), read, first, first);
    expect(policy.reconsider(tools)).toBeUndefined();
    for (let n = 2, round = 5; n <= 3; n++) {
      const before = numbered(n - 1), after = numbered(n);
      const call = advance(round++, before);
      await policy.observed(call, moved, before, after);
      expect(call.notices.join('')).toContain('相邻下一页');
      await policy.observed(resume(round++), batch(n, false), after, after);
      const last = resume(round++);
      await policy.observed(last, batch(n), after, after);
      expect(last.notices.join('')).toContain('dom_observe');
      expect(policy.reconsider(tools)).toContain('dom_click');
      expect(policy.reconsider(tools)).toBeUndefined();
      await policy.observed(observe(round++), read, after, after);
      expect(policy.reconsider(tools)).toBeUndefined();
    }
  });

  it('uses only verified manual navigation when a custom pager is unmarked or an archived view is missing', async () => {
    for (const archived of [false, true]) {
      const policy = new TurnRecovery();
      const from = page(1), to = page(2);
      from.controls[0].label = to.controls[0].label = 'More results';
      policy.failed(scan, undefined, false);
      await policy.observed(advance(2, from), moved, from, to);
      const end = archived ? undefined : to;
      await policy.observed(resume(3), batch(2, false), to, end);
      await policy.observed(resume(4), batch(2), end, end);
      if (!archived) await policy.observed(observe(5), read, to, to);
      expect(policy.reconsider(tools)).toContain(archived ? 'dom_observe' : 'dom_click');
      expect(policy.reconsider(tools)).toBeUndefined();
    }
  });

  it('allows a real stop at a blocked, ambiguous, unproductive or unrelated boundary', async () => {
    const blocked = numbered(2), duplicate = page(2);
    blocked.controls.at(-1).disabled = true;
    duplicate.controls.push({ ...duplicate.controls[0], ref: 'second' });
    for (const [after, result] of [
      [blocked, batch(2)], [duplicate, batch(2)], [numbered(2), batch(2, true, 0)],
      [{ ...numbered(2), url: numbered(2).url + '&sort=changed' }, batch(2)],
      [{ ...numbered(2), dialogCount: 1 }, batch(2)],
    ]) {
      const policy = new TurnRecovery();
      const from = numbered(1);
      policy.failed(scan, undefined, false);
      await policy.observed(advance(2, from), moved, from, numbered(2));
      await policy.observed(resume(3), result, numbered(2), after);
      expect(policy.reconsider(tools)).toBeUndefined();
    }
    const policy = new TurnRecovery();
    await policy.observed(scan, batch(1), page(1), page(1));
    expect(policy.reconsider(tools)).toBeUndefined();
  });
});

describe('observable progress and conservative recovery', () => {
  it('credits new results once across fresh refs, round trips and calls in the same round', async () => {
    const policy = new TurnRecovery();
    const from = page(1), to = page(2);
    expect(await policy.observed(click, moved, from, to)).toBe(true);
    expect(await policy.observed(click, moved, to, page(3))).toBe(false);
    expect(await policy.observed(action('dom_scroll', 3), moved, to, from)).toBe(false);
    expect(await policy.observed(action('dom_click', 4), moved, from, page(10, 'item-2'))).toBe(false);
    expect(await policy.observed(action('dom_click', 5), moved, to, page(4))).toBe(true);
    expect(await policy.observed(action('dom_observe', 6), { summary: '' }, from, to)).toBe(false);
    expect(await policy.observed(action('dom_scroll', 7),
      { ...moved, scroll: { moved: 0 } }, to, page(6))).toBe(false);
  });

  it('credits only new scan batches and avoids replaying a pending or invalid checkpoint', async () => {
    const policy = new TurnRecovery();
    const batch = { summary: '', data: { cursor: 'fresh', recovery: 'continue', rows: [],
      coverage: { throughRow: 20 }, progress: { rows: 20, pages: 0 } } };
    expect(await policy.observed(scan, batch, page(1), page(2))).toBe(true);
    expect(await policy.observed({ ...scan, round: 2 }, batch, page(1), page(2))).toBe(false);
    expect(policy.reconsider(tools)).toContain('cursor');
    expect(policy.reconsider(tools)).toBeUndefined();
    await policy.observed({ ...scan, round: 3 }, batch, page(1), page(2));
    expect(policy.reconsider(tools)).toBeUndefined();
    expect(await policy.observed({ ...scan, round: 4 }, batch, page(2), page(3))).toBe(true);
    expect(policy.reconsider(tools)).toContain('cursor');
    for (const recovery of ['verify', 'restore']) {
      const check = new TurnRecovery();
      const data = { ...batch.data, recovery, progress: { rows: 0, pages: 0 } };
      expect(await check.observed(scan, { summary: '', data }, page(1), page(2))).toBe(false);
      expect(check.reconsider(tools)).toBeUndefined();
    }
  });

  it('follows visible segment and search continuations, excluding fresh unrelated queries', async () => {
    const policy = new TurnRecovery();
    const find = (round: number, query: string, offset: number) =>
      policy.observed(action('dom_find', round, { query, offset }), { summary: '', data: {
        offset, nextOffset: offset + 30, matches: [{ role: 'text', preview: query + offset }],
      } });
    expect(await find(1, 'first', 0)).toBe(false);
    expect(await find(2, 'second', 30)).toBe(false);
    expect(await find(3, 'second', 60)).toBe(true);
    expect(policy.reconsider(['dom_find'])).toContain('nextOffset');
    const segment = (round: number, target: string, top: number) =>
      policy.observed(action('cdp_segment', round), { summary: '', data: { action: {
        segment: { target, top, nextTop: top + 500 },
      } } });
    expect(await segment(4, 'a', 0)).toBe(false);
    expect(await segment(5, 'b', 500)).toBe(false);
    expect(await segment(6, 'b', 1000)).toBe(true);
    expect(policy.reconsider(['cdp_segment'])).toContain('nextTop');
  });

  it('uses only the actual range returned and handles user steering, blocks and unavailable tools', async () => {
    const policy = new TurnRecovery();
    const read = (round: number, offset: number, nextOffset: number | null, text: string) =>
      policy.observed(action('dom_read', round, { offset, source: 'ref', kind: 'value' }),
        { summary: '', data: { offset, nextOffset, text } });
    expect(await read(1, 0, 10, 'first')).toBe(false);
    expect(await read(2, 10, 20, 'second')).toBe(true);
    expect(await read(3, 20, 30, 'second')).toBe(false);
    expect(await read(4, 85, 95, 'unrelated')).toBe(false);
    expect(policy.reconsider(tools)).toBeUndefined();
    policy.clear();
    expect(policy.reconsider(['dom_read'])).toBeUndefined();
    policy.failed(click, 'needs_observation', true);
    expect(policy.reconsider(tools)).toBeUndefined();
    policy.failed(click, 'unknown_result', false);
    expect(policy.reconsider(tools)).toBeUndefined();
    policy.failed(click, 'needs_observation', false);
    expect(policy.reconsider(tools)).toContain('dom_observe');
  });

  it('never suggests resuming from changed data alone, submissions or mismatched delivery', async () => {
    for (const [after, call, result] of [
      [page(1, 'refreshed'), click, moved],
      [page(4), click, moved],
      [{ ...page(2), url: page(2).url + '&filter=changed' }, click, moved],
      [page(2), { ...click, permission: { submissionKey: 'submit' } }, moved],
      [page(2), click, { ...moved, receipt: { delivery: 'different' } }],
      [{ ...page(2), dialogCount: 1 }, click, moved],
    ]) {
      const policy = new TurnRecovery();
      policy.failed(scan, undefined, false);
      await policy.observed(call, result, page(1), after);
      expect(policy.reconsider(tools)).toBeUndefined();
    }
  });
});

describe('partial-result dispatch after a verified alternative worked', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  async function fallback() {
    const from = page(1), to = page(2);
    const browser = {
      attached: true, target: { tabId: 12 }, rememberUrls() {}, remember() {}, interruptActivation() {},
      scope: (page) => page.url,
      read: async () => from,
      prepare: async () => ({}),
      execute: vi.fn(async () => ({ result: { summary: 'ok' },
        after: { status: 'observed', evidence: [], observation: to } })),
    };
    vi.stubGlobal('chrome', { storage: { session: {} } });
    vi.spyOn(db, 'recentSubmissions').mockResolvedValue([]);
    vi.spyOn(db, 'reserveAction').mockResolvedValue({ fresh: true });
    vi.spyOn(db, 'beginDispatched').mockResolvedValue(true);
    vi.spyOn(db, 'markAction').mockResolvedValue({});
    const finish = vi.fn(async () => {});
    const dispatcher = new ToolDispatcher({ id: 'run', input: 'read the catalog' }, browser, () => {},
      () => {}, finish, new AbortController().signal, async () => {});
    await dispatcher.initialize();
    await dispatcher.handle(action('dom_scan', 1,
      { source: 1, mode: 'page', nextRef: from.controls[0].ref }), tools);
    expect(dispatcher.takeReceipt()?.error).toBe(true);
    await dispatcher.handle(action('dom_click', 2, { ref: from.controls[0].ref }), tools);
    const receipt = dispatcher.takeReceipt();
    expect(receipt?.progress).toBe(true);
    expect(JSON.parse(receipt!.text).notices.join('')).toContain('顶部');
    return { dispatcher, browser, finish };
  }
  const report = action('report_partial_result', 3, { answer: '无法继续' });

  it('keeps Pi running across an early pause after a planning note and delivers only the final answer', async () => {
    const from = page(1), to = page(2);
    vi.stubGlobal('chrome', { storage: { session: { get: async () => ({}), set: vi.fn(), remove: vi.fn() } } });
    vi.spyOn(BrowserSession.prototype, 'tools').mockResolvedValue(browserTools.filter(t => tools.includes(t.name)));
    vi.spyOn(BrowserSession.prototype, 'read').mockResolvedValueOnce(from).mockResolvedValue(to);
    vi.spyOn(BrowserSession.prototype, 'prepare').mockResolvedValue({});
    vi.spyOn(BrowserSession.prototype, 'release').mockResolvedValue(undefined);
    const execute = vi.spyOn(BrowserSession.prototype, 'execute').mockResolvedValue({
      result: { summary: 'ok' }, after: { status: 'observed', evidence: [], observation: to }, followed: false,
    });
    const args = {
      source: 1, scope: 'sample', mode: 'page', nextRef: from.controls[0].ref, scrollTarget: '', keyColumn: 0, columns: [],
      minOccurrences: 0, filterColumn: 0, operator: 'contains', value: '', limit: 5, cursor: '', waitForText: [],
    };
    const calls = [
      action('dom_scan', 1, args),
      action('dom_click', 2, { ref: from.controls[0].ref, externalEffect: false, confirmBeforeAction: false, waitForText: [] }),
      action('update_plan', 3, { progress: 'checked first page', steps: ['read second page'] }),
      action('report_partial_result', 4, { answer: 'premature' }),
      action('dom_scan', 5, { ...args, mode: 'current', nextRef: '' }),
      { text: 'read both products' },
    ];
    const model = vi.fn(async () => calls.shift());
    const conversation = await db.createConversation('Catalog');
    const run = await db.startRun(conversation.id, 'Read two products');
    const binding = { tabId: 12, origin: from.origin, documentId: 'tab', marker: 'fixture' };
    await db.updateRun(run.id, { tabId: binding.tabId });
    await new PiTurn(run, binding, respondWith(model), () => {}).drive();
    expect(model.mock.calls[4][0].input.at(-1).content).toContain('continuation_available');
    expect(model.mock.calls[5][0].input.at(-1).content).toContain('item-2');
    expect(execute).toHaveBeenCalledOnce();
    expect(await db.getRun(run.id)).toMatchObject({ status: 'completed' });
    const replies = (await db.listMessages(conversation.id)).filter(m => m.role === 'assistant');
    expect(replies.map(m => m.text)).toEqual(['read both products']);
  });

  it.each(['normal', 'closing', 'steered', 'pending'])('handles %s turns without replaying a click',
    async (mode) => {
      const { dispatcher, browser, finish } = await fallback();
      if (mode === 'steered') dispatcher.steer('停止');
      if (mode === 'pending') dispatcher.outcomes.add({ runId: 'run', status: 'unknown' });
      await dispatcher.handle({ ...report, revision: mode === 'steered' ? 1 : 0,
        budget: { phase: mode === 'closing' ? 'closing' : 'normal' } }, tools);
      if (mode === 'normal') {
        expect(finish).not.toHaveBeenCalled();
        const receipt = dispatcher.takeReceipt();
        expect(receipt?.error).toBe(true);
        expect(receipt?.progress).toBeUndefined();
        expect(JSON.parse(receipt!.text)).toMatchObject({ code: 'continuation_available' });
        await dispatcher.handle({ ...report, round: 4, id: 'another' }, tools);
      }
      expect(finish).toHaveBeenCalledExactlyOnceWith('paused', '执行已暂停',
        expect.objectContaining({ answer: '无法继续' }));
      expect(browser.execute).toHaveBeenCalledOnce();
    });
});
