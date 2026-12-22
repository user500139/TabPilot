import { afterEach, expect, it, vi } from 'vitest';
import { BrowserSession } from '../extension/agent/browser-session';
import { scanList } from '../extension/agent/list-scan';
import { compatibleResize, listSource } from '../extension/agent/list-source';
import { preparePageSize } from '../extension/agent/list-resize';
import { TurnRecovery } from '../extension/agent/recovery';
import { PiTurn } from '../extension/agent/turn';
import { browserTools } from '../extension/browser';
import { historyStore as db } from '../extension/history';
import { respondWith } from './pi-harness';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const first = 'r-first-page';
const next = 'r-next-page';
function catalog(page: number, end = 2) {
  return {
    origin: 'https://test.invalid', url: 'https://test.invalid/catalog?page=' + page,
    title: 'Catalog', pageVisit: page, text: '', viewport: { width: 800, height: 600 }, truncated: false,
    pagination: { page, firstRef: page > 1 ? first : undefined },
    controls: [
      { role: 'button', label: '1', ref: first, disabled: page === 1 },
      { role: 'button', label: 'Next', ref: next, disabled: page === end, pager: { page } },
    ],
    tables: [{ columns: ['Code'], rows: [{ index: 1, cells: ['item-' + page] }], truncated: false,
      coverage: { scope: 'rendered', renderedRows: 1, headers: 0, indexed: false } }],
  };
}

function scan(scope = 'list') {
  return { name: 'dom_scan', args: {
    source: 1, scope, mode: scope === 'list' ? 'page' : 'current', nextRef: scope === 'list' ? next : '',
    scrollTarget: '', keyColumn: 0, columns: [], minOccurrences: 0, filterColumn: 0, operator: 'contains', value: '',
    limit: 10, cursor: '', waitForText: [],
  } };
}
const draft = { text: 'Premature answer' };
const answer = { text: 'Checked the requested range' };
const partial = { name: 'report_partial_result', args: { answer: 'Could not proceed' } };

function sized(size: number) {
  const page = catalog(1, Math.ceil(4 / size));
  const ref = 'r-page-size-' + size;
  page.url += '&status=active&limit=2#/catalog?sort=asc&pageSize=' + size;
  page.pagination.pageSize = { ref, value: size, queryKey: 'pageSize' };
  page.pagination.total = 4;
  // This business field has exactly the same role and label as the pager.
  page.controls.unshift(
    { ref: 'r-business-' + size, role: 'combobox', fieldIndex: 1, label: '每页条数', value: '2', disabled: false },
    { ref, role: 'combobox', fieldIndex: 2, label: '每页条数', value: String(size), disabled: false },
  );
  const [table] = page.tables;
  table.sort = [{ column: 1, direction: 'ascending' }];
  table.coverage.renderedRows = size;
  table.rows = Array.from({ length: size }, (_, i) => ({ index: i + 1, cells: ['item-' + (i + 1)] }));
  return page;
}

async function scanWindow(policy: TurnRecovery, page: ReturnType<typeof sized>, round: number, options = {}) {
  const args = { ...scan().args, mode: 'current', nextRef: '', ...options };
  const browser = { read: async () => page, target: { tabId: 12 } };
  const result = await scanList(browser, page, args, 'test', () => {}, { remove: vi.fn(), set: vi.fn() });
  await policy.observed({ name: 'dom_scan', args, notices: [], round }, result, page, page);
  return result.data;
}

it('closes an earlier gap only after a fresh full scan of the same list at a different page size', async () => {
  const policy = new TurnRecovery();
  const small = sized(2), large = sized(4);
  const initial = await scanWindow(policy, small, 1);
  expect(initial.complete).toBe(false);
  expect(policy.incomplete).toBeTruthy();
  expect(await compatibleResize(small, large, 1)).toBe(true);
  expect((await scanWindow(policy, large, 2, { scope: 'single_page' })).complete).toBe(true);
  expect(policy.incomplete).toBeTruthy();
  expect((await scanWindow(policy, large, 3, { filterColumn: 1, value: 'item-2' })).complete).toBe(true);
  expect(policy.incomplete).toBeTruthy();
  const finished = await scanWindow(policy, large, 4);
  expect(finished.listId).not.toBe(initial.listId);
  expect(finished.complete).toBe(true);
  expect(policy.incomplete).toBeUndefined();
});

it.each(['legacy', 'same label', 'field missing', 'route', 'sort', 'header sort', 'business limit', 'page conflict',
  'URL filter', 'unverified key', 'mismatched key', 'query ambiguity', 'columns', 'table'])(
  'keeps the earlier gap and rejects automated resize on changed or ambiguous %s', async change => {
    const policy = new TurnRecovery();
    const small = sized(2), large = sized(4);
    if (change === 'legacy') delete small.pagination.pageSize;
    if (change === 'same label') large.controls[0].value = '4';
    if (change === 'field missing') large.controls.shift();
    if (change === 'route') large.url = large.url.replace('#/catalog', '#/orders');
    if (change === 'page conflict') for (const page of [small, large]) page.url += '&current=2';
    if (change === 'sort') large.url = large.url.replace('asc', 'desc');
    if (change === 'header sort') large.tables[0].sort[0].direction = 'descending';
    if (change === 'business limit') large.url = large.url.replace('limit=2', 'limit=4');
    if (change === 'URL filter') large.url = large.url.replace('active', 'closed');
    if (change === 'unverified key') delete large.pagination.pageSize.queryKey;
    if (change === 'mismatched key') large.url = large.url.replace('pageSize=4', 'pageSize=2');
    if (change === 'query ambiguity') large.url += '&rowsPerPage=4';
    if (change === 'columns') large.tables[0].columns[0] = 'SKU';
    if (change === 'table') large.tables[0].label = 'Other';
    expect(await compatibleResize(small, large, 1)).toBe(false);
    await scanWindow(policy, small, 1);
    expect((await scanWindow(policy, large, 2)).complete).toBe(true);
    expect(policy.incomplete).toBeTruthy();
  });

it('matches a default size with an explicitly selected size but keeps their cursor routes separate', async () => {
  const small = sized(2), large = sized(4);
  small.url = small.url.split('&pageSize=')[0];
  delete small.pagination.pageSize.queryKey;
  expect(await compatibleResize(small, large, 1)).toBe(true);
  const source = listSource(small, scan().args);
  expect((await source.read(small)).route).not.toBe((await source.read(large)).route);
  large.url += '&status=closed';
  expect(await compatibleResize(small, large, 1)).toBe(false);
});

it.each(['opener', 'filter', 'sort'])('stops before selection when expanding a picker changes the %s', async change => {
  const page = sized(2), opened = structuredClone(page);
  if (change === 'opener') opened.pagination.pageSize.ref = opened.controls[1].ref = 'r-replacement';
  if (change === 'filter') opened.controls[0].value = '4';
  if (change === 'sort') opened.tables[0].sort[0].direction = 'descending';
  opened.pagination.pageSize.options = [{ ref: 'r-larger-size', size: 4 }];
  const browser = {
    target: { tabId: 12 }, prepare: async () => ({}), read: async () => page,
    execute: vi.fn(async () => ({ result: {}, after: { observation: opened } })),
  };
  await expect(preparePageSize(browser, page, scan().args, () => {})).rejects.toThrow('list_fixed');
  expect(browser.execute).toHaveBeenCalledTimes(1);
});

it('retains strict cursor identity when a verified offscreen size changes without changing the URL', async () => {
  const small = sized(2), large = sized(4);
  for (const page of [small, large]) {
    page.url = page.url.split('&pageSize=')[0];
    delete page.pagination.pageSize.queryKey;
    delete page.pagination.pageSize.ref;
    page.controls.splice(1, 1);
  }
  expect(await compatibleResize(small, large, 1)).toBe(true);
  const source = listSource(small, scan().args);
  const a = await source.read(small), b = await source.read(large);
  expect(a.coverageKey).toBe(b.coverageKey);
  expect(a.identity).not.toBe(b.identity);
  expect(a.goal).not.toBe(b.goal);
});

it('rejects resuming through a resize, then accepts a new complete fixed-size traversal', async () => {
  const policy = new TurnRecovery();
  const small = sized(1), large = sized(4);
  const args = { ...scan().args, limit: 1 };
  let current = small, saved = {};
  const storage = {
    get: async () => structuredClone(saved),
    set: async value => { saved = structuredClone(value); },
    remove: async () => { saved = {}; },
  };
  const browser = {
    target: { tabId: 12 }, prepare: async () => ({}), read: async () => current,
    execute: vi.fn(async () => {
      current = structuredClone(small);
      current.url = small.url.replace('page=1', 'page=2');
      current.pagination.page = 2;
      current.controls.at(-1).pager.page = 2;
      current.tables[0].rows[0].cells = ['item-2'];
      return { result: {}, after: { observation: current } };
    }),
  };
  const run = (request = args) => scanList(browser, current, request, 'test', () => {}, storage);
  const initial = await run();
  expect(initial.data).toMatchObject({ reason: 'batch_limit', coverage: { firstPage: 1, lastPage: 2 } });
  await policy.observed({ name: 'dom_scan', args, round: 1, notices: [] }, initial, small, current);
  current = large;
  await expect(run({ ...args, cursor: initial.data.cursor })).rejects.toThrow('断点已失效');
  expect(browser.execute).toHaveBeenCalledTimes(1);
  expect(policy.incomplete).toBeTruthy();
  const fixed = { ...args, scope: 'list_fixed' };
  const full = await run(fixed);
  expect(full.data.complete).toBe(true);
  await policy.observed({ name: 'dom_scan', args: fixed, round: 2, notices: [] }, full, large, large);
  expect(policy.incomplete).toBeUndefined();
});

it('binds an expanded scan to the same visible rows, DOM range, position and exact filters', async () => {
  const full = sized(4);
  const range = { revision: 't-table', first: 1, last: 4 };
  full.tables[0].coverage = { ...full.tables[0].coverage, wholeTable: true, domRange: range };
  const visible = structuredClone(full);
  visible.tables[0].rows = visible.tables[0].rows.slice(1, 3);
  delete visible.tables[0].coverage.wholeTable;
  visible.tables[0].coverage.scope = 'window';
  const source = listSource(visible, scan().args);
  expect((await source.start(full)).table.rows).toHaveLength(4);
  for (const change of [
    p => { delete p.tables[0].coverage.wholeTable; },
    p => { p.tables[0].coverage.domRange.revision = 'replacement'; },
    p => { p.tables[0].coverage.domRange.last++; },
    p => { p.tables[0].rows[1].cells[0] = 'changed'; },
    p => { p.tables[0].rows[1].index = 3; },
    p => { p.scrollY = 120; },
    p => { p.controls[0].value = 'other'; },
    p => { p.url += '&filter=other'; },
    p => { p.tables[0].sort[0].direction = 'descending'; },
  ]) {
    const mutated = structuredClone(full);
    change(mutated);
    await expect(source.start(mutated)).rejects.toThrow('列表未稳定');
  }
});

async function scenario(sequence: unknown[], input = 'List matching items on this webpage', initial = 2, end = 2) {
  let view = catalog(initial, end);
  vi.stubGlobal('chrome', { storage: { session: { remove: vi.fn(), set: vi.fn() } } });
  vi.spyOn(BrowserSession.prototype, 'tools').mockResolvedValue(browserTools);
  vi.spyOn(BrowserSession.prototype, 'read').mockImplementation(async () => view);
  vi.spyOn(BrowserSession.prototype, 'prepare').mockResolvedValue({});
  vi.spyOn(BrowserSession.prototype, 'release').mockResolvedValue(undefined);
  const clicks: unknown[] = [];
  vi.spyOn(BrowserSession.prototype, 'execute').mockImplementation(async (name, args) => {
    if (name === 'dom_observe') return { result: { summary: 'ok', data: view }, followed: false };
    if (name !== 'dom_click') throw Error('unexpected browser operation');
    clicks.push(args.ref);
    view = catalog(args.ref === first ? 1 : view.pagination.page + 1, end);
    return { result: { summary: 'ok' }, after: { status: 'observed', evidence: [], observation: view }, followed: false };
  });
  const model = vi.fn(async () => {
    if (!sequence.length) throw Error('review loop');
    return sequence.shift();
  });
  const conversation = await db.createConversation('Catalog');
  const run = await db.startRun(conversation.id, input);
  const binding = { tabId: 12, origin: view.origin, documentId: 'tab', marker: 'fixture' };
  await db.updateRun(run.id, { tabId: binding.tabId });
  const turn = new PiTurn(run, binding, respondWith(model), () => {});
  return {
    turn, model, clicks,
    async finish() {
      await turn.drive();
      const messages = await db.listMessages(conversation.id);
      return { run: await db.getRun(run.id), replies: messages.filter(m => m.role === 'assistant').map(m => m.text) };
    },
  };
}

it('finishes a full-list request when published manual clicks cover the remaining pages', async () => {
  const request = scan();
  Object.assign(request.args, { mode: 'current', nextRef: '' });
  const click = { name: 'dom_click', args: { ref: next, externalEffect: false, confirmBeforeAction: false, waitForText: [] } };
  const test = await scenario([request, { name: 'dom_observe', args: {} }, click, click, answer], undefined, 1, 3);
  const result = await test.finish();
  expect(test.model.mock.calls[1][0].input.at(-1).content).toContain('need_paging');
  expect(test.model.mock.calls[4][0].input.at(-1).content).toContain('共 3 页');
  expect(test.clicks).toEqual([next, next]);
  expect(result).toMatchObject({ replies: [answer.text], run: { status: 'completed' } });
});

it('reconsiders an ordinary draft from page two in Pi, then reads both pages from the beginning', async () => {
  const test = await scenario([scan(), { name: 'update_plan', args: { progress: 'At page 2', steps: ['Check range'] } },
    draft, { name: 'dom_click', args: { ref: first, externalEffect: false, confirmBeforeAction: false, waitForText: [] } },
    draft, scan(), answer]);
  const result = await test.finish();
  expect(test.model.mock.calls[1][0].input.at(-1).content).toContain('start_required');
  expect(JSON.stringify(test.model.mock.calls[3][0].input)).not.toContain(draft.text);
  expect(test.model.mock.calls[4][0].input.at(-1).content).toContain('已核实返回第 1 页');
  const data = JSON.parse(test.model.mock.calls.at(-1)[0].input.at(-1).content).data;
  expect(data).toMatchObject({ complete: true, coverage: { firstPage: 1, lastPage: 2, scanned: 2 } });
  expect(test.clicks).toEqual([first, next]);
  expect(result).toMatchObject({ replies: [answer.text], run: { status: 'completed' } });
});

it.each([
  [draft, answer, answer.text],
  [draft, partial, partial.args.answer],
  [partial, answer, answer.text],
])('shares one review between text and pause and never marks a remaining gap complete (%#)', async (a, b, reply) => {
  const test = await scenario([scan(), a, b]);
  expect(await test.finish()).toMatchObject({ run: { status: 'paused' }, replies: [reply] });
  expect(test.model).toHaveBeenCalledTimes(3);
  expect(test.clicks).toEqual([]);
});

it.each(['single_page', 'sample'])('respects the limited scope %s', async scope => {
  const test = await scenario([scan(scope), answer], 'Read the first item on this pagination slice only');
  expect(await test.finish()).toMatchObject({ run: { status: 'completed' }, replies: [answer.text] });
  expect(test.model).toHaveBeenCalledTimes(2);
  expect(test.clicks).toEqual([]);
});

it('does not let a narrower follow-up scan close an outstanding full-list request', async () => {
  const test = await scenario([scan(), scan('single_page'), draft, answer]);
  expect(await test.finish()).toMatchObject({ run: { status: 'paused' }, replies: [answer.text] });
  expect(test.model).toHaveBeenCalledTimes(4);
  expect(test.clicks).toEqual([]);
});

it('does not carry a stale scope check through a user correction', async () => {
  const test = await scenario([scan(), answer]);
  await test.turn.step();
  await test.turn.steer('No more reading. Just explain the current step.');
  expect(await test.finish()).toMatchObject({ run: { status: 'completed' }, replies: [answer.text] });
  expect(test.model).toHaveBeenCalledTimes(2);
  expect(test.clicks).toEqual([]);
});

it('recovers a batch lost during private refresh across Pi runs before dispatching another click', async () => {
  let page = 1, stored = {}, fail = false, batchId: string | undefined;
  const current = () => {
    const view = catalog(page);
    view.controls[1].disabled = page === 4;
    return view;
  };
  const storage = {
    get: async () => structuredClone(stored),
    set: async value => {
      stored = structuredClone(value);
      const state = Object.values(value)[0];
      if (state.delivery?.callId === 'lost') {
        batchId = state.delivery.data.batchId;
        fail = true;
      }
    },
    remove: async () => { stored = {}; },
  };
  vi.stubGlobal('chrome', { storage: { session: storage } });
  vi.spyOn(BrowserSession.prototype, 'tools').mockResolvedValue(browserTools);
  vi.spyOn(BrowserSession.prototype, 'read').mockImplementation(async () => {
    if (fail) {
      fail = false;
      throw Object.assign(new Error('private refresh failed'), { code: 'stale_document' });
    }
    return current();
  });
  vi.spyOn(BrowserSession.prototype, 'prepare').mockResolvedValue({});
  vi.spyOn(BrowserSession.prototype, 'release').mockResolvedValue(undefined);
  const execute = vi.spyOn(BrowserSession.prototype, 'execute').mockImplementation(async name => {
    if (name !== 'dom_click') throw Error(name);
    page++;
    return { result: { summary: 'ok' }, after: { status: 'observed', evidence: [], observation: current() }, followed: false };
  });
  const conversation = await db.createConversation('Batch recovery');
  const binding = { tabId: 12, origin: current().origin, documentId: 'tab', marker: 'fixture' };
  const request = scan();
  request.args.limit = 2;
  const sequence = [
    { ...request, id: 'lost' },
    { ...request, id: 'recover', args: { ...request.args, cursor: 'latest' } },
    { ...request, id: 'continue', args: { ...request.args, cursor: 'latest' } },
    answer,
  ];
  const model = vi.fn(async () => sequence.shift());
  async function run() {
    const task = await db.startRun(conversation.id, 'Continue scanning');
    await db.updateRun(task.id, { tabId: binding.tabId });
    await new PiTurn(task, binding, respondWith(model), () => {}).drive();
    return task.id;
  }
  const first = await run();
  expect(await db.reading(first, 'lost')).toBeUndefined();
  expect(page).toBe(3);
  expect(batchId).toBeTruthy();
  const second = await run();
  const replayed = await db.reading(second, 'recover');
  expect(replayed).toMatchObject({ batchId, complete: false, coverage: { scanned: 3, delivered: 0 } });
  const last = await db.reading(second, 'continue');
  expect(last).toMatchObject({ complete: true, coverage: { scanned: 4, matched: 4, delivered: 3 } });
  expect(execute).toHaveBeenCalledTimes(3);
  expect([...replayed.rows, ...last.rows].map(row => row.cells[0])).toEqual(['item-1', 'item-2', 'item-3', 'item-4']);
  expect(model.mock.calls[2][0].input.at(-1).content).toContain('item-2');
  expect(await db.getRun(second)).toMatchObject({ status: 'completed' });
  expect(stored).toEqual({});
});
