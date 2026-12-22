import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanList } from '../extension/agent/list-scan';

const nextRef = 'r-next-page';
const args = {
  source: 1, scope: 'list', mode: 'scroll', nextRef: '', scrollTarget: 'document', limit: 50, cursor: '',
  minOccurrences: 0, filterColumn: 0, operator: 'contains', value: '', columns: ['Code'], keyColumn: 0, waitForText: [],
};

// Only shorten the stability-poll delay for these deterministic observations.
beforeEach(() => {
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => schedule(fn, ms === 100 ? 0 : ms, ...rest));
});
afterEach(() => vi.restoreAllMocks());

function list(count = 24, max = 736) {
  const env = {
    page: 1, last: 2, top: 0, filter: 'active', path: '/list', expanded: false, sticky: false, loseScroll: false,
    sameContent: false, gap: 0, revisionChanged: false, stale: false,
    pageSize: 0, total: 0,
  };
  const controls = () => [
    { role: 'search', ref: 'r-search-box', label: 'Status', value: env.filter, fieldIndex: 1 },
    ...(env.pageSize ? [{ role: 'combobox', ref: 'r-page-size', label: 'Page size', value: String(env.pageSize) }] : []),
    ...((env.top === max || env.sticky) ? [{
      role: 'button', ref: nextRef, label: 'Next page', pager: { page: env.page }, disabled: env.page === env.last,
    }] : []),
  ];
  function snapshot(source?: number) {
    const { page, top } = env;
    const rendered = env.pageSize === 10 ? Math.floor(count / 2) : count;
    const whole = source === 1 && env.expanded;
    const size = Math.min(rendered, count === 24 ? 15 : 20);
    const first = whole ? 0 : Math.floor((rendered - size) * Math.floor(top / 712) / Math.floor(max / 712));
    const rows = Array.from({ length: whole ? rendered : size }, (_, n) => ({
      index: first + n + 3, cells: [(env.sameContent ? 1 : page) + '-' + (first + n), String(first + n)],
    })).filter(row => row.index !== env.gap);
    const revision = 'table-' + page + (env.revisionChanged && top > 0 || env.stale ? '-new' : '');
    return {
      origin: 'https://test.invalid', url: 'https://test.invalid' + env.path + '?page=' + page,
      pagination: { page, ...(env.pageSize && { total: env.total, pageSize: {
        value: env.pageSize, ref: 'r-page-size', options: [{ value: '10', size: 10 }, { value: '20', size: 20 }],
      } }) }, scrollY: top, controls: controls(), offscreenPager: !env.sticky && top !== max,
      scrollAreas: [{ target: 'document', label: 'Page', top, max, rect: { h: 950 } }],
      tables: [{ columns: ['Code', 'Amount'], verticalTarget: 'document', rows, truncated: false,
        coverage: { scope: whole ? 'rendered' : 'window', ...(whole && { wholeTable: true }),
          first: rows[0].index, last: rows.at(-1).index, renderedRows: rendered, indexed: false, headers: 1,
          domRange: { first: 3, last: rendered + 2, revision } } }],
    };
  }
  let saved = {};
  const storage = {
    get: async () => structuredClone(saved),
    set: async value => { saved = structuredClone(value); },
    remove: async () => { saved = {}; },
  };
  const actions: (string | number)[] = [];
  const browser = {
    target: { tabId: 9 },
    prepare: async () => ({}),
    read: vi.fn(async (source?: number) => snapshot(source)),
    execute: async (name, params) => {
      if (name === 'dom_select') {
        expect(params.ref).toBe('r-page-size');
        actions.push('resize');
        env.pageSize = Number(params.value);
      } else if (name === 'dom_scroll') {
        actions.push(params.delta);
        env.top = Math.max(0, Math.min(max, env.top + params.delta));
        if (env.top === max && env.loseScroll) {
          env.loseScroll = false;
          return { result: {} };
        }
      } else {
        expect(name).toBe('dom_click');
        expect(params.ref).toBe(nextRef);
        actions.push('next');
        env.page++;
      }
      // Browser writes still publish an ordinary, viewport-only observation.
      return { result: {}, after: { observation: snapshot() } };
    },
  };
  const run = (patch = {}) => scanList(browser, snapshot(), { ...args, ...patch }, 'tail', () => {}, storage);
  return { env, run, actions, browser, checkpoint: () => Object.values(saved)[0] };
}

describe('an unchanged final window', () => {
  it.each([[74, 24, 736, 24], [24, 233, 11395, 3]])(
    'finishes slice %i with %i continuous native rows, max %i and only %i px left', async (page, count, max, tail) => {
      const { env, run, actions } = list(count, max);
      env.page = env.last = page;
      const rows: number[] = [];
      let cursor = '';
      for (let batch = 0; batch < 5; batch++) {
        const { data } = await run({ scope: 'single_page', cursor });
        rows.push(...data.rows.map(row => row.index));
        if (!data.cursor) {
          expect(data).toMatchObject({ reason: 'scroll_end', complete: true, issues: [],
            coverage: { firstPage: page, scanned: count, throughRow: count + 2 } });
          break;
        }
        expect(data.reason).toBe('result_limit');
        cursor = data.cursor;
      }
      expect(rows).toEqual(Array.from({ length: count }, (_, i) => i + 3));
      expect(actions).toEqual(Array((max - tail) / 712 + 1).fill(712));
    });

  it.each([false, true])('resumes the adjacent page after a lost final scroll (legacy checkpoint %s)', async legacy => {
    const { env, run, actions, checkpoint } = list();
    env.loseScroll = true;
    const pending = (await run()).data;
    expect(pending).toMatchObject({ reason: 'action_not_verified', recovery: 'verify', coverage: { scanned: 24 } });
    expect(checkpoint()).toMatchObject({ pending: 'scroll', pendingEnd: true });
    if (legacy) delete checkpoint().pendingEnd;
    env.page = 2;
    const result = (await run({ cursor: 'latest' })).data;
    expect(result).toMatchObject({ complete: true, coverage: { pages: 2, scanned: 48, throughRow: 26 } });
    expect(result.rows.map(r => r.cells[0])).toEqual(Array.from({ length: 24 }, (_, n) => '2-' + n));
    expect(actions).toEqual([712, 712, -736, 712, 712]);
  });

  it.each([
    ['skip', {}, { page: 3 }, 'page_gap'],
    ['filter', {}, { filter: 'closed' }, 'source_or_filters_changed'],
    ['route', {}, { path: '/elsewhere' }, 'checkpoint_mismatch'],
    ['repeated content', {}, { sameContent: true }, 'repeated_page'],
    ['missing row', { gap: 18 }, {}, 'page_changed'],
    ['missing tail', { gap: 26 }, {}, 'page_changed'],
    ['changed revision', { revisionChanged: true }, {}, 'page_changed'],
  ])('does not promote an unresolved scroll after %s', async (_, before, after, reason) => {
    const { env, run, actions } = list();
    Object.assign(env, before, { loseScroll: true });
    const first = (await run()).data;
    Object.assign(env, { page: 2, gap: 0, revisionChanged: false }, after);
    const { data } = await run({ cursor: first.cursor });
    expect(data).toMatchObject({ complete: false, reason, rows: [], cursor: first.cursor, recovery: 'verify' });
    expect(actions).toEqual([712, 712]);
  });
});

describe('private whole-table observations', () => {
  it.each([{ scope: 'single_page' }, { scope: 'sample' }, { scope: 'list_fixed' }, { limit: 1 }])(
    'leaves the registered size untouched for %j', async patch => {
      const { env, run, actions } = list();
      Object.assign(env, { expanded: true, sticky: true, pageSize: 10, total: 40 });
      const { data } = await run(patch);
      expect(data.resize).toBeUndefined();
      expect(actions).toEqual([]);
    });

  it('does not touch the picker for an invalid column or an action that requires review', async () => {
    const { env, run, actions, browser } = list();
    Object.assign(env, { expanded: true, sticky: true, pageSize: 10, total: 40 });
    await expect(run({ columns: ['missing'] })).rejects.toThrow('列名');
    browser.prepare = async () => ({ permission: { review: true } });
    await expect(run()).rejects.toThrow('list_fixed');
    expect(actions).toEqual([]);
  });

  it.each([40, 41])('binds a fresh pager after resizing in scroll mode and checks %i logical records', async total => {
    const { env, run, actions } = list();
    Object.assign(env, { expanded: true, sticky: true, pageSize: 10, total });
    const first = (await run()).data;
    expect(first).toMatchObject({ resize: { from: 10, to: 20 }, steps: 1, nextRef,
      pageSize: 20, recovery: 'next_page', coverage: { scanned: 24 } });
    expect(actions).toEqual(['resize']);
    const last = (await run({ cursor: first.cursor, mode: 'both', nextRef: first.nextRef })).data;
    expect(last).toMatchObject({ reason: 'last_page', complete: total === 40,
      issues: total === 40 ? [] : ['page_count_changed'], coverage: { scanned: 48, pages: 2 } });
    expect(actions).toEqual(['resize', 'next']);
  });

  it.each([false, true])('resumes a completed page at batch_limit with one transition (manual: %s)', async manual => {
    const { env, run, actions } = list();
    Object.assign(env, { expanded: true, sticky: true, last: 3 });
    const request = { mode: 'both', nextRef, limit: 1 };
    const first = (await run(request)).data;
    expect(first).toMatchObject({ reason: 'batch_limit', nextRef, complete: false,
      coverage: { pages: 2, lastPage: 2, scanned: 48 } });
    if (manual) env.page++;
    const last = (await run({ ...request, cursor: first.cursor })).data;
    expect(last).toMatchObject({ reason: 'last_page', complete: true, progress: { rows: 24, pages: 1 },
      coverage: { pages: 3, scanned: 72, duplicates: 0 } });
    expect(last.rows.map(r => r.cells[0])).toEqual(Array.from({ length: 24 }, (_, i) => '3-' + i));
    expect(actions).toEqual(manual ? ['next'] : ['next', 'next']);
  });

  it('moves straight to an offscreen pager within the scroll limit, even across row-result boundaries', async () => {
    const { env, run, actions } = list(233, 11395);
    env.expanded = true;
    const rows: number[] = [];
    let cursor = '';
    for (let batch = 0; batch < 6; batch++) {
      const { data } = await run({ cursor });
      rows.push(...data.rows.map(row => row.index));
      if (data.reason === 'scroll_end') {
        expect(data).toMatchObject({ complete: false, recovery: 'next_page', nextRef, coverage: { scanned: 233 } });
        break;
      }
      expect(data.reason).toBe('result_limit');
      cursor = data.cursor;
    }
    expect(rows).toEqual(Array.from({ length: 233 }, (_, i) => i + 3));
    expect(actions).toEqual([4000, 4000, 3395]);
  });

  it('uses one scroll to expose a pager and does not reset an already verified second page', async () => {
    const { env, run, actions } = list();
    env.expanded = true;
    const first = (await run()).data;
    expect(first).toMatchObject({ recovery: 'next_page', nextRef, coverage: { scanned: 24 } });
    const second = (await run({ cursor: first.cursor, mode: 'both', nextRef })).data;
    expect(second).toMatchObject({ complete: true, reason: 'last_page', coverage: { pages: 2, scanned: 48 } });
    expect(actions).toEqual([736, 'next']);
  });

  it('uses a visible verified pager directly and still checks every adjacent page', async () => {
    const { env, run, actions } = list();
    Object.assign(env, { expanded: true, sticky: true, top: 200, last: 3 });
    const { data } = await run({ mode: 'both', nextRef });
    expect(data).toMatchObject({ complete: true, coverage: { pages: 3, scanned: 72, duplicates: 0 } });
    expect(actions).toEqual(['next', 'next']);
  });

  it('refuses to continue a partial result after the table was replaced with identical text', async () => {
    const { env, run, actions } = list(233, 11395);
    env.expanded = true;
    const first = (await run()).data;
    expect(first.reason).toBe('result_limit');
    env.stale = true;
    const second = (await run({ cursor: first.cursor })).data;
    expect(second).toMatchObject({ reason: 'checkpoint_mismatch', complete: false, rows: [] });
    expect(actions).toEqual([]);
  });

  it('keeps current window limited to the public observation', async () => {
    const { env, run, actions, browser } = list();
    env.expanded = true;
    const { data } = await run({ mode: 'current', scrollTarget: '' });
    expect(data).toMatchObject({ complete: false, reason: 'need_scroll', coverage: { scanned: 15 } });
    expect(browser.read).toHaveBeenCalledExactlyOnceWith();
    expect(actions).toEqual([]);
  });
});
