import { afterEach, expect, it, vi } from 'vitest';
import { respondWith } from './pi-harness';
import { PiTurn } from '../extension/agent/turn';
import { BrowserSession } from '../extension/agent/browser-session';
import { historyStore as db } from '../extension/history';
import * as browser from '../extension/browser';
import { checkHistory, historyDirections } from '../extension/browser/kernel/history';
import { moveHistory, safeReturnUrl } from '../extension/browser/navigation';

vi.mock('../extension/browser/opened-tab', () => ({
  watchOpenedTab: () => ({ take: async () => undefined, close() {} }),
}));

const origin = 'https://shop.invalid';
const binding = { tabId: 17, origin, marker: 'test', documentId: 'doc' };
const list = origin + '/inventory?page=2';
const item = origin + '/item';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reports only direction availability and rechecks before history traversal', () => {
  vi.stubGlobal('navigation', undefined);
  expect(historyDirections()).toBeUndefined();
  expect(checkHistory('back')).toEqual({ confirmation: null });
  const nav = { canGoBack: true, canGoForward: false, entries: vi.fn() };
  vi.stubGlobal('navigation', nav);
  expect(historyDirections()).toEqual({ back: true, forward: false });
  expect(checkHistory('back')).toEqual({ confirmation: null });
  nav.canGoBack = false;
  for (const direction of ['back', 'forward'])
    expect(() => checkHistory(direction)).toThrow(expect.objectContaining({ code: 'history_unavailable' }));
  expect(checkHistory('reload')).toEqual({ confirmation: null });
  expect(nav.entries).not.toHaveBeenCalled();
});

it('after replaceState, suggests an observed directory and lets Pi recover without dispatching back', async () => {
  vi.stubGlobal('navigation', { canGoBack: false, canGoForward: false });
  const notice = { history: historyDirections(), origin, controls: [] };
  const directory = { ...notice, url: list, text: '库存 52 件', controls: [{ ref: 'r-12345678', label: '详情', role: 'button' }] };
  const detail = { ...notice, url: item, text: '仓位 HZ-714' };
  let page = directory;
  const attach = vi.fn();
  vi.stubGlobal('chrome', {
    debugger: { attach },
    scripting: { executeScript: async ({ args: [op, , args] }: { args: any[] }) => {
      let result;
      try {
        const data = op === 'observe' ? page : op === 'revision' ? 'fixture'
          : args.action === 'dom_history' ? checkHistory(args.direction) : { confirmation: null };
        result = { ok: true, data };
      } catch (err: any) {
        result = { ok: false, code: err.code, message: err.message };
      }
      return [{ frameId: 0, documentId: binding.documentId, result }];
    } },
  });
  const execute = vi.spyOn(browser, 'executeAction').mockImplementation(async (_binding, name, args) => {
    if (name === 'dom_observe') return { summary: '已观察', data: page };
    if (name === 'dom_click') page = detail;
    else if (name === 'dom_navigate' && args.url === list) page = { ...directory, text: '库存 43 件' };
    else throw new Error('unexpected dispatch ' + name);
    return { summary: '已导航', data: { dispatched: true } };
  });
  const task = await db.startRun((await db.createConversation()).id, '核实详情并返回目录');
  const calls = [
    { id: 'read', name: 'dom_observe' },
    { id: 'open', name: 'dom_click', args: {
      ref: 'r-12345678', externalEffect: false, confirmBeforeAction: false, waitForText: ['HZ-714'],
    } },
    { id: 'back', name: 'dom_history', args: { direction: 'back', waitForText: [] } },
    { id: 'return', name: 'dom_navigate', args: { url: list, waitForText: ['43 件'] } },
    { text: 'HZ-714，43 件' },
  ];
  const results: any[] = [];
  const native = respondWith(async ({ input }) => {
    if (input.at(-1)?.role === 'toolResult') results.push(JSON.parse(input.at(-1).content));
    return calls.shift();
  });
  await new PiTurn(task, binding, native, () => {}).drive();
  expect(execute.mock.calls.map(([, name]) => name), JSON.stringify(results)).toEqual(['dom_observe', 'dom_click', 'dom_navigate']);
  expect(results[1].notices.join(' ')).toContain('dom_navigate');
  expect(results[1].notices.join(' ')).toContain(list);
  expect(results[2]).toMatchObject({
    code: 'history_unavailable', dispatched: false, error: expect.stringContaining(list),
  });
  expect(results[3].page).toMatchObject({ url: list, text: '库存 43 件' });
  expect((await db.listActions(task.id))[2]).toMatchObject({
    status: 'failed', result: { dispatched: false, code: 'history_unavailable' },
  });
  expect((await db.getRun(task.id)).status).toBe('completed');
  expect(attach).not.toHaveBeenCalled();
});

it('suggests only safe pages actually emitted in this turn', async () => {
  const task = await db.startRun((await db.createConversation()).id, '返回');
  const session = new BrowserSession(task, binding, vi.fn(), new AbortController().signal, () => {});
  session.rememberUrls('访问 ' + list);
  session.remember(origin + '/link');
  expect(session.returnHint(item)).not.toContain(origin);
  for (const url of ['https://elsewhere.invalid/list', origin + '/delete?id=42', origin + '/list?token=private',
    origin + '/item#opaque', 'https://private@shop.invalid/list', origin + '/bad%zz', 'not a URL']) {
    expect(safeReturnUrl(url, origin), url).toBe(false);
    session.remember(url, true);
  }
  expect(session.returnHint(item)).not.toContain(origin);
  session.remember(list, true);
  session.remember(item, true);
  expect(session.returnHint(item)).toContain(list);
  await expect(session.prepare('dom_history', { direction: 'return' }, undefined))
    .rejects.toMatchObject({ code: 'history_unavailable' });
});

it('the final CDP check rejects an inaccessible entry without disclosing it or navigating', async () => {
  const sendCommand = vi.fn(async () => ({
    currentIndex: 1, entries: [{ id: 7, url: 'https://private.invalid/secret' }, { id: 8, url: item }],
  }));
  vi.stubGlobal('chrome', {
    debugger: { attach: vi.fn(), detach: vi.fn(async () => {}), onDetach: { addListener: vi.fn() }, sendCommand },
  });
  await expect(moveHistory(binding, 'back', vi.fn(), () => {})).rejects.toMatchObject({
    code: 'history_unavailable', message: expect.not.stringMatching(/private|secret/),
  });
  expect(sendCommand.mock.calls).toEqual([[{ tabId: binding.tabId }, 'Page.getNavigationHistory', undefined]]);
});
