import { afterEach, expect, it, vi } from 'vitest';
import { BrowserSession } from '../extension/agent/browser-session';
import { PiTurn } from '../extension/agent/turn';
import { browserTools } from '../extension/browser';
import { historyStore as db } from '../extension/history';
import { respondWith } from './pi-harness';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const first = 'r-first-page';
const next = 'r-next-page';
function catalog(page: number) {
  return {
    origin: 'https://test.invalid', url: 'https://test.invalid/catalog?page=' + page,
    title: 'Catalog', pageVisit: page, text: '', viewport: { width: 800, height: 600 }, truncated: false,
    pagination: { page, firstRef: page > 1 ? first : undefined },
    controls: [
      { role: 'button', label: '1', ref: first, disabled: page === 1 },
      { role: 'button', label: 'Next', ref: next, disabled: page === 2, pager: { page } },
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

async function scenario(sequence: unknown[], input = 'List matching items on this webpage') {
  let view = catalog(2);
  vi.stubGlobal('chrome', { storage: { session: { remove: vi.fn(), set: vi.fn() } } });
  vi.spyOn(BrowserSession.prototype, 'tools').mockResolvedValue(browserTools);
  vi.spyOn(BrowserSession.prototype, 'read').mockImplementation(async () => view);
  vi.spyOn(BrowserSession.prototype, 'prepare').mockResolvedValue({});
  vi.spyOn(BrowserSession.prototype, 'release').mockResolvedValue(undefined);
  const clicks: unknown[] = [];
  vi.spyOn(BrowserSession.prototype, 'execute').mockImplementation(async (name, args) => {
    if (name !== 'dom_click') throw Error('unexpected browser operation');
    clicks.push(args.ref);
    view = catalog(args.ref === first ? 1 : 2);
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
