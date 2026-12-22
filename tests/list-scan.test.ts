import { describe, expect, it, vi } from 'vitest';
import { scanList } from '../extension/agent/list-scan';
import { TurnRecovery } from '../extension/agent/recovery';
import { checkArgs } from '../extension/browser/tools';
import { historyStore as db } from '../extension/history';

const args = {
  source: 1, scope: 'list', nextRef: 'r-1234567890', mode: 'page', scrollTarget: '', limit: 12, cursor: '',
  minOccurrences: 0, filterColumn: 2, operator: 'gt', value: '2', columns: ['Code'], keyColumn: 1, waitForText: [],
};
function view(n: number, values: string[][], last = false) {
  return {
    origin: 'https://test.invalid', url: 'https://test.invalid/list',
    controls: [{ label: 'Next page', role: 'button', ref: args.nextRef, pager: { page: n }, disabled: last }],
    tables: [{ columns: ['Code', 'Amount'], rows: values.map((cells, i) => ({ index: i + 2, cells })), truncated: false }],
  };
}
function fixture(pages) {
  let n = 0, saved = {};
  const storage = {
    get: async () => structuredClone(saved),
    set: async value => { saved = structuredClone(value); },
    remove: async () => { saved = {}; },
  };
  const browser = {
    target: { tabId: 8 },
    read: async () => pages[n],
    prepare: vi.fn(async () => ({})),
    execute: vi.fn(async () => ({ result: {}, after: { observation: pages[++n] } })),
  };
  return {
    run: (options = {}, check = () => {}, owner?: { runId: string; callId: string }) =>
      scanList(browser, pages[n], { ...args, ...options }, 'conversation', check, storage, owner),
    jump: (index: number) => { n = index; },
    checkpoint: () => structuredClone(saved),
    browser,
  };
}

const scroll = { mode: 'scroll', scrollTarget: 'document', nextRef: '' };
const both = { mode: 'both', scrollTarget: 'document' };

function viewport(page: number, top: number, last = false) {
  const visible = view(page, [[page + '-' + top, '3']], last);
  visible.tables[0].rows[0].index = top ? 3 : 2;
  Object.assign(visible.tables[0], {
    rowCount: 3, verticalTarget: 'document',
    coverage: { scope: 'window', indexed: true, headers: 1, renderedRows: 1 },
  });
  const category = { role: 'text', label: 'Choose', value: 'Blue', fieldIndex: 1, ref: 'category-' + page };
  const size = { role: 'text', label: 'Choose', value: '20', fieldIndex: 2, ref: 'size-' + page };
  return {
    ...visible, url: visible.url + '?current=' + page + '&sort=asc',
    controls: top ? [category, size, ...visible.controls] : [category],
    scrollAreas: [{ target: 'document', label: 'Page', top, max: 75, rect: { h: 100 } }],
  };
}
describe('dom_scan', () => {
  it('requires bounded steps, valid refs and a dedicated mode', () => {
    expect(() => checkArgs('dom_scan', args)).not.toThrow();
    for (const patch of [{ limit: 0 }, { limit: 51 }, { limit: 2.5 }, { mode: 'scroll' },
      { nextRef: '' }, { waitForText: ['wrong'] }, { cursor: 'guess' }, { scope: 'single_page' },
      { minOccurrences: -1 }, { minOccurrences: 1.2 }, { minOccurrences: 10_001 }])
      expect(() => checkArgs('dom_scan', { ...args, ...patch })).toThrow();
  });

  it('batches, resumes with fresh refs, and preserves duplicate and conflict counts', async () => {
    const pages = [
      view(1, [['a', '3'], ['b', '4']]),
      view(2, [['b', '4'], ['c', '2']]),
      view(3, [['b', '6'], ['d', 'no amount'] ], true),
    ];
    const { run, browser } = fixture(pages);
    const first = (await run({ limit: 1 })).data;
    expect(first).toMatchObject({ reason: 'batch_limit', complete: false, coverage: { matched: 2, scanned: 3, duplicates: 1 } });
    expect(first.rows.map(r => r.cells[0])).toEqual(['a', 'b']);
    const nextRef = 'r-abcdefgh12';
    pages[1].controls[0].ref = nextRef;
    await expect(run({ cursor: first.cursor, nextRef, value: '4' })).rejects.toThrow('断点已失效');
    const second = (await run({ cursor: first.cursor, nextRef })).data;
    expect(second).toMatchObject({ reason: 'last_page', complete: false,
      coverage: { pages: 3, matched: 3, conflicts: 1, skipped: 1, duplicates: 1 } });
    expect(second.issues).toEqual(['duplicate_key', 'key_conflict', 'unreadable_filter_values']);
    expect(second.rows).toEqual([{ page: 3, index: 2, cells: ['b'] }]);
    expect(browser.execute).toHaveBeenCalledTimes(2);
  });

  it('covers 270 synthetic pages in bounded calls, including the short last page', async () => {
    const ids = Array.from({length:2696}, (_,i) => String(i + 1));
    const pages = Array.from({length:270}, (_,n) => view(n+1,
      ids.slice(n*10, n*10+10).map(id => [id, Number(id)%100 === 96 ? '3' : '2']), n === 269));
    const {run,browser} = fixture(pages);
    const hits: string[] = [];
    let cursor = '';
    // Each page is already settled. Skip the browser polling interval only in this simulation.
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) =>
      schedule(fn, ms === 100 ? 0 : ms, ...args));
    try {
      for (let batch = 1; batch <= 6; batch++) {
        const {data} = await run({cursor,limit:50});
        hits.push(...data.rows.map(row => row.cells[0]));
        if (batch < 6) {
          expect(data.reason).toBe('batch_limit');
          expect(data.complete).toBe(false);
          cursor = data.cursor;
        } else {
          expect(data).toMatchObject({complete:true,reason:'last_page',
            coverage:{pages:270,scanned:2696,matched:27,skipped:0,duplicates:0}});
        }
      }
      expect(hits).toEqual(ids.filter(id => Number(id)%100 === 96));
      expect(browser.execute).toHaveBeenCalledTimes(269);
    } finally {
      timer.mockRestore();
    }
  }, 15000);

  it('keeps an interrupted batch recoverable without replaying the dispatched click', async () => {
    const { run, browser } = fixture([view(1, [['a', '3']]), view(2, [['b', '7']], true)]);
    await expect(run({}, () => {
      if (browser.execute.mock.calls.length) throw new Error('stop');
    })).rejects.toThrow('stop');
    const result = (await run({ cursor: 'latest' })).data;
    expect(result.complete).toBe(true);
    expect(result.rows.map(r => r.cells[0])).toEqual(['a', 'b']);
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost acknowledgement against Pi before consuming another page', async () => {
    const { run, browser } = fixture([
      view(1, [['a', '3']]), view(2, [['b', '7']]), view(3, [['c', '4']], true),
    ]);
    const reading = vi.spyOn(db, 'reading');
    try {
      const owner = { runId: 'first', callId: 'done' };
      const first = await run({ limit: 1 }, undefined, owner);
      expect(first.data.coverage.delivered).toBe(0);
      // No ack was received by the extension. Pi did persist both rows.
      reading.mockResolvedValue(first.data);
      const last = await run({ cursor: 'latest' }, undefined, { runId: 'second', callId: 'last' });
      expect(reading).toHaveBeenCalledWith('first', 'done');
      expect(last.data.coverage).toMatchObject({ scanned: 3, matched: 3, delivered: 2 });
      expect(last.data.rows.map(r => r.cells[0])).toEqual(['c']);
      expect(last.data.batchId).not.toBe(first.data.batchId);
      expect(last.data.listId).toBe(first.data.listId);
      // A different batch (or a partial receipt) cannot release the final rows.
      await last.acknowledge!();
      reading.mockResolvedValue({ ...last.data, rows: [] });
      const replay = await run({ cursor: first.data.cursor }, undefined, { runId: 'third', callId: 'again' });
      expect(replay.data).toEqual(last.data);
      expect(browser.execute).toHaveBeenCalledTimes(2);
      reading.mockResolvedValue(replay.data);
      await replay.acknowledge!();
      await expect(run({ cursor: 'latest' })).rejects.toThrow('断点已失效');
    } finally { reading.mockRestore(); }
  });

  it('can recover the lost rows with latest even if the last page removed its pager', async () => {
    const last = view(2, [['b', '4']]);
    last.controls = [];
    last.url += '?page=2';
    const { run, browser } = fixture([view(1, [['a', '3']]), last]);
    const reading = vi.spyOn(db, 'reading').mockResolvedValue(undefined);
    try {
      const pending = await run({}, undefined, { runId: 'first', callId: 'lost' });
      const request = { ...args, cursor: 'latest', nextRef: '' };
      expect(() => checkArgs('dom_scan', request)).not.toThrow();
      const replay = await run(request, undefined, { runId: 'second', callId: 'recovered' });
      expect(replay.data).toMatchObject({ batchId: pending.data.batchId, complete: false,
        reason: 'pager_missing', rows: [{ cells: ['a'] }, { cells: ['b'] }] });
      reading.mockResolvedValue(replay.data);
      await replay.acknowledge!();
      await expect(run(request)).rejects.toThrow('下一页控件');
      expect(browser.execute).toHaveBeenCalledTimes(1);
    } finally { reading.mockRestore(); }
  });

  it('normalizes disabled filters and equivalent columns without weakening an active filter', async () => {
    const { run } = fixture([
      view(1, [['a', '3']]), view(2, [['b', '7']]), view(3, [['c', '4']], true),
    ]);
    const first = await run({ filterColumn: 0, operator: 'contains', value: '', limit: 1 });
    const resume = { columns: ['#1'], cursor: first.data.cursor, operator: 'equals', value: 'ignored' };
    await expect(run(resume)).rejects.toThrow('断点已失效');
    const last = await run({ ...resume, filterColumn: 0 });
    expect(last.data).toMatchObject({ complete: true, columns: ['Code'], coverage: { matched: 3 } });
  });

  it('resumes a projection, grouping and literal filter without storing the operand in session storage', async () => {
    const value = 'private-search-term';
    const pages = [view(1, [['a', value], ['b', 'none']]), view(2, [['a', 'other']]), view(3, [['a', value]], true)];
    const { run, checkpoint } = fixture(pages);
    const first = await run({ filterColumn: 2, operator: 'equals', value, minOccurrences: 2, keyColumn: 0, limit: 1 });
    expect(first.data.rows).toEqual([]);
    expect(JSON.stringify(checkpoint())).not.toContain(value);
    const resume = { ...args, cursor: first.data.cursor, operator: 'resume', columns: [], value: '',
      keyColumn: 0, filterColumn: 0, minOccurrences: 0 };
    expect(() => checkArgs('dom_scan', resume)).not.toThrow();
    for (const patch of [{ cursor: '' }, { columns: ['#2'] }, { value }, { keyColumn: 1 },
      { filterColumn: 1 }, { minOccurrences: 3 }])
      expect(() => checkArgs('dom_scan', { ...resume, ...patch })).toThrow();
    const origin = pages[1].origin;
    pages[1].origin = 'https://elsewhere.invalid';
    await expect(run(resume)).rejects.toThrow('原筛选条件已不在内存中');
    pages[1].origin = origin;
    const last = await run(resume);
    expect(last.data).toMatchObject({ complete: true, columns: ['Code'], rows: [{ page: 3, cells: ['a'] }] });
  });

  it('distinguishes numeric headers, explicit positions and ambiguous duplicate headers', async () => {
    const page = view(1, [['Feb', 'Mar']], true);
    page.tables[0].columns = ['2', '3'];
    const { run } = fixture([page]);
    const { data } = await run({ columns: ['2', '#2'], filterColumn: 0 });
    expect(data.columns).toEqual(['2', '3']);
    expect(data.rows[0].cells).toEqual(['Feb', 'Mar']);
    page.tables[0].columns = ['2', '2'];
    await expect(run({ columns: ['2'] })).rejects.toThrow('列名不存在或有重复');
    expect((await run({ columns: ['#2'], filterColumn: 0 })).data.rows[0].cells).toEqual(['Mar']);
  });

  it('stops at page gaps, duplicate page cycles, missing pager, or an unsafe operation', async () => {
    const first = view(1, [['a', '3']]);
    const second = view(2, [['b', '4']]);
    const { run, browser } = fixture([first, second]);
    browser.prepare.mockResolvedValueOnce({ permission: { review: true } });
    expect((await run()).data.reason).toBe('action_not_verified');
    expect(browser.execute).not.toHaveBeenCalled();
    for (const [pages, reason] of [
      [[first, view(3, [['c', '7']])], 'page_gap'],
      [[first, second, view(3, [['a', '3']])], 'repeated_page'],
      [[first, { ...second, controls: [] }], 'pager_missing'],
    ]) expect((await fixture(pages).run()).data).toMatchObject({ reason, complete: false });
    await expect(fixture([{ ...first, controls: [] }]).run()).rejects.toThrow('下一页控件');
  });

  it('checks continuity during virtual scrolling, detects missing rows and de-duplicates overlap', async () => {
    const area = 's-' + '1'.repeat(24);
    const options = { mode: 'scroll', scrollTarget: area, nextRef: '', minOccurrences: 0, filterColumn: 0, keyColumn: 0 };
    function virtual(start: number, top: number) {
      return {
        origin: 'https://test.invalid', controls: [], scrollAreas: [{ target: area, top, max: 75, rect: { h: 100 } }],
        tables: [{ verticalTarget: area, columns: ['Code'], rowCount: 5, truncated: false,
          coverage: { scope: 'window', indexed: true, headers: 1, renderedRows: 3 },
          rows: [start, start + 1, start + 2].map(index => ({ index, cells: [String(index)] })) }],
      };
    }
    const { run, browser } = fixture([virtual(2, 0), virtual(3, 75)]);
    expect((await run(options)).data).toMatchObject({
      reason: 'scroll_end', complete: true, coverage: { scanned: 4, duplicates: 2, throughRow: 5 },
    });
    expect(browser.execute.mock.calls[0].slice(0, 2)).toEqual(['dom_scroll', { target: area, axis: 'y', delta: 75, waitForText: [] }]);
    const gap = (await fixture([virtual(2, 0), virtual(6, 75)]).run(options)).data;
    expect(gap.issues).toContain('row_gap');
    expect(gap.complete).toBe(false);
  });

  it('restores scroll position before consuming a new page that kept its old offset', async () => {
    const area = 's-' + '2'.repeat(24);
    const viewport = (page: number, top: number) => {
      const data = view(page, [[page + '-' + top, '3']], page === 2);
      data.tables[0].rows[0].index = top === 0 ? 2 : 3;
      return { ...data, scrollAreas: [{ target: area, top, max: 75, rect: { h: 100 } }] };
    };
    const { run, browser } = fixture([viewport(1, 0), viewport(1, 75), viewport(2, 75),
      viewport(2, 0), viewport(2, 75)]);
    const { data } = await run({ mode: 'both', scrollTarget: area });
    expect(data.rows.map(r => r.cells[0])).toEqual(['1-0', '1-75', '2-0', '2-75']);
    expect(browser.execute.mock.calls.map(([, args]) => args.delta)).toEqual([75, undefined, -75, 75]);
  });

  it('allows the last page to fit without its previous scroll area', async () => {
    const area = 's-' + '3'.repeat(24);
    const first = { ...view(1, [['A', '5']]),
      scrollAreas: [{ target: area, top: 0, max: 0, rect: { h: 100 } }] };
    const last = view(2, [['B', '8']], true);
    last.tables[0].coverage = { scope: 'rendered' };
    const { run } = fixture([first, last]);
    const { data } = await run({ mode: 'both', scrollTarget: area });
    expect(data.reason).toBe('last_page');
    expect(data.rows.map(r => r.cells[0])).toEqual(['A', 'B']);
  });

  it('splits large results inside a page without skipping a row', async () => {
    const values = Array.from({ length: 40 }, (_, i) => [String(i).padEnd(220, 'x'), '5']);
    const { run, browser } = fixture([view(1, values, true)]);
    const first = (await run()).data;
    expect(first.reason).toBe('result_limit');
    const second = (await run({ cursor: first.cursor })).data;
    expect([...first.rows, ...second.rows].map(r => r.cells[0])).toEqual(values.map(v => v[0]));
    expect(second.complete).toBe(true);
    expect(browser.execute).not.toHaveBeenCalled();
  });
});

describe('requested coverage and traversal mode', () => {
  it('never certifies a rendered window when the pager may be below the fold or clipped', async () => {
    const page = view(1, [['A', '4']]);
    page.controls = [];
    Object.assign(page.tables[0], { coverage: { scope: 'rendered' }, verticalTarget: 'document' });
    const current = { mode: 'current', nextRef: '' };
    for (const hidden of [
      { scrollAreas: [{ target: 'document', top: 0, max: 545 }] },
      { scrollAreas: [{ target: 'document', top: 545, max: 545 }] },
      { controlsTruncated: true },
      { offscreenPager: true },
    ]) {
      const { run } = fixture([{ ...page, ...hidden }]);
      expect((await run(current)).data).toMatchObject({
        complete: false, reason: 'unverified_pagination', issues: ['unverified_pagination'],
      });
      expect((await run({ ...current, scope: 'single_page' })).data.complete).toBe(true);
    }
  });

  it.each(['path', 'query', 'hash', 'field'])('keeps unfinished goals across a changed %s', async change => {
    const page = view(1, [['A', '4']]);
    page.tables[0].coverage = { scope: 'rendered' };
    page.url += '?page=1&status=open#/orders?sort=asc';
    page.controls.push({ role: 'search', label: 'Query', fieldIndex: 1, ref: 'r-query', value: 'Red' });
    const other = structuredClone(page);
    other.controls[0].disabled = true;
    if (change === 'path') other.url = other.url.replace('/list', '/archive');
    if (change === 'query') other.url = other.url.replace('open', 'closed');
    if (change === 'hash') other.url = other.url.replace('asc', 'desc');
    if (change === 'field') other.controls[1].value = 'Blue';
    const policy = new TurnRecovery();
    const scan = async (current, round) => {
      const options = { ...args, mode: 'current', nextRef: '' };
      const result = await fixture([current]).run(options);
      await policy.observed({ name: 'dom_scan', round, args: options, notices: [] }, result, current, current);
    };
    await scan(page, 1);
    expect(policy.incomplete).toBeTruthy();
    await scan(other, 2);
    expect(policy.incomplete).toBeTruthy();
    expect(policy.review()).toBeTruthy();
    page.controls[0].disabled = true;
    await scan(page, 3);
    expect(policy.incomplete).toBeUndefined();
  });

  it('starts a full scan only from the first page and never clicks the offered first control itself', async () => {
    const second = viewport(2, 75, true);
    second.pagination = { page: 2, firstRef: 'r-explicit-first' };
    const { run, browser } = fixture([second]);
    const { data } = await run(scroll);
    expect(data).toMatchObject({ reason: 'start_required', complete: false, recovery: 'restart',
      firstRef: second.pagination.firstRef, rows: [], steps: 0 });
    expect(data.cursor).toBeUndefined();
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it('resets a retained scroll offset on the first page before collecting any rows', async () => {
    const { run, browser } = fixture([viewport(1, 75, true), viewport(1, 0), viewport(1, 75, true)]);
    const { data } = await run(scroll);
    expect(data).toMatchObject({ complete: true, coverage: { scanned: 2, firstPage: 1 } });
    expect(data.rows.map(r => r.index)).toEqual([2, 3]);
    expect(browser.execute.mock.calls.map(c => c[1].delta)).toEqual([-75, 75]);
  });

  it('separates the visible window, a requested slice and the end of a list', async () => {
    const single = view(1, [['A', '4']], true);
    single.tables[0].coverage = { scope: 'rendered' };
    const options = { mode: 'current', nextRef: '' };
    const { run } = fixture([single]);
    expect((await run(options)).data.complete).toBe(true);
    single.controls[0].disabled = false;
    expect((await run(options)).data).toMatchObject({ reason: 'need_paging', complete: false });
    single.controls[0].pager = {};
    expect((await run({ ...options, scope: 'single_page' })).data.complete).toBe(true);
    single.controls.push({ ...single.controls[0], ref: 'r-another-pager' });
    expect((await run(options)).data).toMatchObject({ reason: 'ambiguous_pager', complete: false });
  });

  it('does not certify scroll_end with two competing pagers and no known page number', async () => {
    const pages = [viewport(1, 0), viewport(1, 75)];
    for (const page of pages) page.url = page.origin;
    pages[1].controls = ['r-pager-a', 'r-pager-b'].map(ref => ({ ref, pager: {}, label: 'Next', role: 'button' }));
    const { data } = await fixture(pages).run(scroll);
    expect(data).toMatchObject({ reason: 'ambiguous_pager', complete: false });
  });
});

describe('counting filtered rows by projected values', () => {
  const frequency = { keyColumn: 0, filterColumn: 2, operator: 'not_equals', value: 'summary', minOccurrences: 3 };
  it('filters before counting and emits once across a checkpoint and page change', async () => {
    const { run } = fixture([
      view(1, [['A', 'summary'], ['A', '1'], ['B', '1'], ['A', '2']]),
      view(2, [['B', 'summary'], ['B', '2']]),
      view(3, [['A', '3'], ['A', '4']], true),
    ]);
    const first = (await run({ ...frequency, limit: 1 })).data;
    expect(first.rows).toEqual([]);
    await expect(run({ ...frequency, cursor: first.cursor, minOccurrences: 2 })).rejects.toThrow('断点已失效');
    const last = (await run({ ...frequency, cursor: first.cursor })).data;
    expect(last.rows).toEqual([{ page: 3, index: 2, cells: ['A'] }]);
    expect(last).toMatchObject({ complete: true, coverage: { scanned: 8, matched: 1 } });
  });

  it('does not count twice or drop a tuple at a result size boundary', async () => {
    const names = Array.from({ length: 60 }, (_, i) => String(i).padEnd(160, 'x'));
    const { run } = fixture([view(1, names.flatMap(id => [[id, '1'], [id, '2'], [id, '3']]), true)]);
    const first = (await run(frequency)).data;
    expect(first.reason).toBe('result_limit');
    const last = (await run({ ...frequency, cursor: first.cursor })).data;
    expect([...first.rows, ...last.rows].map(r => r.cells[0])).toEqual(names);
    expect(last.coverage).toMatchObject({ scanned: 180, matched: 60 });
  });

  it('does not group hidden or empty keys and rejects a group column used as a unique key', async () => {
    const { run } = fixture([view(1, [['[已隐藏]', '1'], ['', '1']], true)]);
    await expect(run({ ...frequency, keyColumn: 1 })).rejects.toThrow('唯一行键');
    expect((await run({ ...frequency, minOccurrences: 1 })).data).toMatchObject({
      complete: false, rows: [], coverage: { skipped: 2 }, issues: ['unreadable_group_values'],
    });
  });
});

describe('scan checkpoint transitions', () => {
  it('keeps same-named fields distinct as they enter and leave the viewport', async () => {
    for (const legacy of [false, true]) {
      const first = viewport(1, 0), last = viewport(1, 75, true);
      if (legacy) {
        for (const page of [first, last]) for (const c of page.controls) delete c.fieldIndex;
      }
      const { data } = await fixture([first, last]).run(scroll);
      expect(data).toMatchObject({ complete: true, reason: 'scroll_end', progress: { rows: 2, pages: 0 } });
      expect(data.cursor).toBeUndefined();
    }
  });

  it('catches a changed field despite a new ref, retains the cursor, and resumes only after verification', async () => {
    const changed = viewport(1, 75, true);
    Object.assign(changed.controls[0], { ref: 'replacement', value: 'Green' });
    const { run, browser } = fixture([viewport(1, 0), changed]);
    const stopped = (await run(scroll)).data;
    expect(stopped).toMatchObject({ reason: 'source_or_filters_changed', complete: false, recovery: 'verify' });
    const resume = { ...scroll, cursor: stopped.cursor };
    const retry = (await run(resume)).data;
    expect(retry).toMatchObject({ reason: stopped.reason, rows: [], cursor: stopped.cursor });
    changed.controls[0].value = 'Blue';
    const restored = (await run(resume)).data;
    expect(restored).toMatchObject({ complete: true, progress: { pages: 0, rows: 1 } });
    expect(restored.rows.map(r => r.cells[0])).toEqual(['1-75']);
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });

  it('adds a verified pager at the bottom, then resumes while that pager is offscreen', async () => {
    const { run, browser } = fixture([
      viewport(1, 0), viewport(1, 75), viewport(2, 75, true), viewport(2, 0), viewport(2, 75, true),
    ]);
    const first = (await run(scroll)).data;
    expect(first).toMatchObject({ complete: false, recovery: 'next_page', nextRef: args.nextRef });
    const second = (await run({ ...both, cursor: first.cursor, limit: 2 })).data;
    expect(second).toMatchObject({ reason: 'batch_limit', recovery: 'continue', progress: { rows: 1, pages: 1 } });
    expect(second.nextRef).toBeUndefined();
    const resume = { ...args, ...both, nextRef: '', cursor: second.cursor };
    expect(() => checkArgs('dom_scan', resume)).not.toThrow();
    const third = (await run(resume)).data;
    expect(third).toMatchObject({ complete: true, progress: { rows: 1, pages: 0 } });
    expect([first, second, third].flatMap(data => data.rows.map(r => r.cells[0])))
      .toEqual(['1-0', '1-75', '2-0', '2-75']);
    expect(browser.execute.mock.calls.map(([name]) => name)).toEqual(['dom_scroll', 'dom_click', 'dom_scroll', 'dom_scroll']);
  });

  it('requires an explicit first pager, even when a scroll checkpoint has seen one', async () => {
    const { run, browser } = fixture([viewport(1, 0), viewport(1, 75)]);
    const { data } = await run(scroll);
    const noPager = { ...args, ...both, nextRef: '' };
    expect(() => checkArgs('dom_scan', noPager)).toThrow();
    await expect(run({ ...noPager, cursor: data.cursor })).rejects.toThrow('下一页控件');
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });

  it('allows a separate ordinary click only after verifying the adjacent page, query and table', async () => {
    const pages = [viewport(1, 0), viewport(1, 75), viewport(2, 75, true), viewport(2, 0), viewport(2, 75, true)];
    const { run, jump, browser } = fixture(pages);
    const first = (await run(scroll)).data;
    const resume = { ...scroll, cursor: first.cursor };
    jump(2);
    const current = pages[2];
    pages[2] = viewport(3, 75);
    expect((await run(resume)).data).toMatchObject({ reason: 'page_gap', rows: [], cursor: first.cursor });
    pages[2] = { ...current, url: current.url.replace('asc', 'desc') };
    expect((await run(resume)).data).toMatchObject({ reason: 'checkpoint_mismatch', rows: [] });
    pages[2] = structuredClone(current);
    pages[2].controls[0].value = 'Red';
    expect((await run(resume)).data.reason).toBe('source_or_filters_changed');
    pages[2] = structuredClone(current);
    pages[2].tables[0].columns[0] = 'Name';
    await expect(run(resume)).rejects.toThrow('断点已失效');
    pages[2] = current;
    const second = (await run(resume)).data;
    expect(second).toMatchObject({ complete: true, progress: { pages: 1, rows: 2 }, coverage: { scanned: 4, pages: 2 } });
    expect(second.rows.map(r => r.cells[0])).toEqual(['2-0', '2-75']);
    expect(browser.execute.mock.calls.map(([, action]) => action.delta)).toEqual([75, -75, 75]);
  });

  it('never repeats a click with a missing receipt, even if its original control is still visible', async () => {
    const { run, browser, jump } = fixture([view(1, [['a', '3']]), view(2, [['b', '3']], true)]);
    browser.execute.mockResolvedValueOnce({ result: {} });
    const receipt = (await run()).data;
    expect(receipt).toMatchObject({ recovery: 'verify', reason: 'action_not_verified', complete: false });
    const unresolved = (await run({ cursor: 'latest' })).data;
    expect(unresolved).toMatchObject({ recovery: 'verify', rows: [], progress: { rows: 0, pages: 0 } });
    jump(1);
    const second = (await run({ cursor: receipt.cursor })).data;
    expect(second).toMatchObject({ complete: true, progress: { rows: 1, pages: 1 } });
    expect(second.rows.map(r => r.cells[0])).toEqual(['b']);
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });

  it('does not accept a manually switched page when page numbers are unavailable', async () => {
    const pages = [viewport(1, 0), viewport(1, 75), viewport(2, 75, true)];
    for (const page of pages) {
      page.url = 'https://test.invalid/list';
      for (const c of page.controls) if (c.pager) c.pager = {};
    }
    const { run, jump, browser } = fixture(pages);
    const first = (await run(scroll)).data;
    jump(2);
    const result = (await run({ ...scroll, cursor: first.cursor })).data;
    expect(result).toMatchObject({ complete: false, reason: 'checkpoint_mismatch', rows: [], recovery: 'restore' });
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });
});

describe('list scope and continuity', () => {
  it('refuses the same table shape on a different route, including a changed SPA query', async () => {
    for (const url of [
      'https://test.invalid/other?current=2&status=open',
      'https://test.invalid/list?current=2&status=closed',
      'https://test.invalid/list?current=2&status=open#/items?sort=reverse',
    ]) {
      const first = { ...view(1, [['a', '3']]), url: 'https://test.invalid/list?current=1&status=open' };
      const second = { ...view(2, [['b', '5']], true), url };
      const { run, browser } = fixture([first, second]);
      const start = (await run()).data;
      expect(start).toMatchObject({ complete: false, reason: 'source_or_filters_changed', recovery: 'verify' });
      const pending = (await run({ cursor: start.cursor })).data;
      expect(pending).toMatchObject({ reason: 'checkpoint_mismatch', rows: [], progress: { rows: 0, pages: 0 } });
      second.url = 'https://test.invalid/list?current=2&status=open';
      const verified = (await run({ cursor: start.cursor })).data;
      expect(verified.complete).toBe(true);
      expect(verified.rows.map(r => r.cells[0])).toEqual(['b']);
      expect(browser.execute).toHaveBeenCalledTimes(1);
    }
  });

  it('recognizes a page number change inside a hash query but not a filter change while scrolling', async () => {
    const pages = [viewport(1, 0), viewport(1, 75), viewport(2, 75, true), viewport(2, 0), viewport(2, 75, true)];
    for (const page of pages) page.url = page.url.replace('/list?', '/#/list?');
    const { run, jump } = fixture(pages);
    const first = (await run(scroll)).data;
    jump(2);
    pages[3].url = pages[3].url.replace('asc', 'desc');
    const changed = (await run({ ...scroll, cursor: first.cursor })).data;
    expect(changed).toMatchObject({
      recovery: 'verify', reason: 'source_or_filters_changed', rows: [], coverage: { pages: 2, scanned: 2 },
    });
  });

  it('checks a filter again when it reappears after a manual page change and automatic reset', async () => {
    const pages = [viewport(1, 0), viewport(1, 75), viewport(2, 75, true), viewport(2, 0), viewport(2, 75, true)];
    for (const i of [1, 2, 4]) pages[i].controls.shift();
    pages[3].controls[0].value = 'Orange';
    const { run, jump } = fixture(pages);
    const first = (await run(scroll)).data;
    jump(2);
    const changed = (await run({ ...scroll, cursor: first.cursor })).data;
    expect(changed).toMatchObject({ reason: 'source_or_filters_changed', rows: [], coverage: { scanned: 2 } });
    pages[3].controls[0].value = 'Blue';
    expect((await run({ ...scroll, cursor: changed.cursor })).data.complete).toBe(true);
  });

  it('can split a rendered last page after the scrolling container disappears', async () => {
    const values = Array.from({ length: 40 }, (_, i) => [String(i).padEnd(200, 'x'), '5']);
    const area = 's-' + '3'.repeat(24);
    const first = { ...view(1, [['start', '5']]),
      scrollAreas: [{ target: area, label: 'List', top: 0, max: 0, rect: { h: 100 } }] };
    const last = view(2, values, true);
    last.tables[0].coverage = { scope: 'rendered' };
    const { run, browser } = fixture([first, last]);
    const options = { mode: 'both', scrollTarget: area };
    const start = (await run(options)).data;
    expect(start).toMatchObject({ reason: 'result_limit', recovery: 'continue', scrollTarget: area });
    const end = (await run({ ...options, cursor: start.cursor })).data;
    expect(end).toMatchObject({ complete: true, coverage: { scanned: 41 } });
    expect(browser.execute).toHaveBeenCalledTimes(1);
  });
});

describe('the pager is below a fully rendered table', () => {
  function catalog(n: number, top = 141) {
    const result = view(n, Array.from({ length: 4 }, (_, i) => [n + '-' + i, '5']), n === 3);
    const filter = { ref: 'r-stock-filter', role: 'search', label: 'Stock', value: 'active', fieldIndex: 1 };
    Object.assign(result.tables[0], {
      verticalTarget: 'document',
      coverage: { scope: 'rendered', indexed: false, renderedRows: 4, headers: 1,
        first: 2, last: 5, domRange: { first: 2, last: 5, revision: 'table-' + n } },
    });
    return { ...result, pagination: { page: n }, offscreenPager: !top, scrollY: top,
      scrollAreas: [{ target: 'document', label: 'Page', top, max: 141, rect: { h: 760 } }],
      controls: [filter, ...top ? result.controls : []] };
  }

  it('accepts a settled pager-only scroll without recounting any rows', async () => {
    const frames = [1, 2, 3].flatMap(n => [catalog(n), catalog(n, 0), catalog(n)]);
    const { run, browser } = fixture(frames);
    const { data } = await run(both);
    expect(data).toMatchObject({ reason: 'last_page', complete: true, steps: 8, issues: [],
      coverage: { pages: 3, scanned: 12, matched: 12, duplicates: 0 } });
    expect(data.rows.map(row => row.cells[0])).toEqual([1, 2, 3].flatMap(n => [0, 1, 2, 3].map(i => n + '-' + i)));
    expect(browser.execute.mock.calls.map(([, action]) => action.delta ?? 'next'))
      .toEqual([-141, 570, 'next', -141, 570, 'next', -141, 570]);
  });

  async function manual() {
    const policy = new TurnRecovery();
    let round = 0;
    let current = catalog(1);
    const request = { ...args, mode: 'current', nextRef: '' };
    const { data } = await fixture([current]).run(request);
    await policy.observed({ name: 'dom_scan', round: ++round, args: request, notices: [] }, {
      summary: '', data: { ...data, reason: 'wait_timeout', recovery: 'verify' },
    }, current, current);
    async function step(name: string, to, ref = args.nextRef, publish = true) {
      const call = { name, round: ++round, args: { ref }, notices: [] };
      await policy.observed(call, {
        summary: '', ...(publish && { observation: { id: round, page: to } }),
        ...(name !== 'dom_observe' && { progress: { outcome: 'changed' } }),
      }, current, to);
      current = to;
      return call.notices;
    }
    return { step, policy };
  }

  it.each([false, true])('accepts a complete manual traversal after a timeout (scroll between clicks: %s)', async scrollAgain => {
    const { policy, step } = await manual();
    await step('dom_observe', catalog(1));
    await step('dom_click', catalog(2));
    if (scrollAgain) {
      await step('dom_scroll', catalog(2, 0));
      await step('dom_scroll', catalog(2));
    }
    expect(policy.incomplete).toBeTruthy();
    const notices = await step('dom_click', catalog(3));
    if (scrollAgain) await step('dom_scroll', catalog(3, 0));
    expect(notices.join('')).toContain('共 3 页');
    expect(policy.incomplete).toBeUndefined();
    expect(policy.review()).toBeUndefined();
  });

  it('accepts adjacent page numbers, but rejects a disabled Next that conflicts with a later numbered page', async () => {
    function numbered(n: number, end: number) {
      const page = catalog(n);
      const buttons = ['Previous', ...Array.from({ length: end }, (_, i) => String(i + 1))]
        .map(label => ({ label, ref: 'r-number-' + label, role: 'button', disabled: false }));
      page.controls.splice(1, 0, ...buttons);
      return page;
    }
    for (const end of [3, 4]) {
      const { policy, step } = await manual();
      await step('dom_observe', numbered(1, end));
      await step('dom_click', numbered(2, end), 'r-number-2');
      await step('dom_click', numbered(3, end), 'r-number-3');
      expect(!!policy.incomplete).toBe(end > 3);
    }
  });

  it.each([
    'private first page', 'private middle page', 'skip page', 'wrong target', 'other route', 'changed query',
    'changed filter', 'renamed table', 'missing middle row', 'missing end row', 'missing column',
    'unreadable cell', 'partial window', 'repeated content', 'enabled next', 'ambiguous end', 'busy',
  ])('keeps the obligation open after %s', async kind => {
    const { policy, step } = await manual();
    const middle = catalog(2), last = catalog(3);
    if (kind === 'other route') middle.url += '/other';
    if (kind === 'changed query') middle.url += '?sort=reverse';
    if (kind === 'changed filter') middle.controls[0].value = 'inactive';
    if (kind === 'renamed table') middle.tables[0].label = 'other';
    if (kind === 'missing middle row') middle.tables[0].rows[2].index++;
    if (kind === 'missing end row') middle.tables[0].rowCount = 6;
    if (kind === 'missing column') middle.tables[0].rows[2].cells.pop();
    if (kind === 'unreadable cell') middle.tables[0].rows[2].cells[0] = '[已隐藏]';
    if (kind === 'partial window') middle.tables[0].coverage.scope = 'window';
    if (kind === 'repeated content') last.tables = catalog(1).tables;
    if (kind === 'enabled next') last.controls[1].disabled = false;
    if (kind === 'ambiguous end') last.controls.push({ ...last.controls[1], ref: 'r-other-pager' });
    if (kind === 'busy') last.busy = true;
    await step('dom_observe', catalog(1), undefined, kind !== 'private first page');
    if (kind !== 'skip page') await step('dom_click', middle,
      kind === 'wrong target' ? 'r-stock-filter' : args.nextRef, kind !== 'private middle page');
    await step('dom_click', last);
    expect(policy.incomplete).toBeTruthy();
  });
});
