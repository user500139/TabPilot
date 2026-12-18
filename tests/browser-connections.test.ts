import { candidateFor, PanelBridge } from '../extension/browser/targets';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  connectPlaywright, executeAction, playwrightReady, releasePlaywright, type Binding, type HostRpc,
} from '../extension/browser';

let binding: Binding;
const ready: HostRpc = async () => ({ ready: true });

beforeEach(() => {
  binding = { marker: crypto.randomUUID(), tabId: 3, documentId: 'doc', origin: 'https://example.test' };
  vi.stubGlobal('chrome', {
    scripting: {
      async executeScript() {
        return [{ frameId: 0, documentId: binding.documentId, result: { ok: true, data: {} } }];
      },
    },
  });
});

afterEach(async () => {
  await releasePlaywright(binding, ready);
  vi.unstubAllGlobals();
});

it('ignores a successful status response after the connection has been released', async () => {
  await connectPlaywright(binding, ready);
  const pending = Promise.withResolvers<{ready: boolean}>();
  const probe = playwrightReady(binding, () => pending.promise);
  await releasePlaywright(binding, ready);
  pending.resolve({ ready: true });
  expect(await probe).toBe(false);
});

it('does not let a late failed probe remove a new connection on the same document', async () => {
  await connectPlaywright(binding, ready);
  const pending = Promise.withResolvers<{ready: boolean}>();
  const probe = playwrightReady(binding, () => pending.promise);
  await releasePlaywright(binding, ready);
  await connectPlaywright(binding, ready);
  pending.resolve({ ready: false });
  expect(await probe).toBe(false);
  expect(await playwrightReady(binding, ready)).toBe(true);
});

it('cancels a click when its preflight connection has been replaced', async () => {
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const rpc: HostRpc = async (method, { op }) => {
    if (method === 'pw.action') {
      calls.push(op);
      if (op === 'read') {
        checked.resolve();
        await resume.promise;
      }
    }
    return { ready: true };
  };
  await connectPlaywright(binding, rpc);
  const click = executeAction(binding, 'pw_click', {
    ref: 'r-example123', externalEffect: false, confirmBeforeAction: false, waitForText: [],
  }, rpc);
  await checked.promise;
  await releasePlaywright(binding, rpc);
  await connectPlaywright(binding, rpc);
  resume.resolve();
  await expect(click).rejects.toMatchObject({ code: 'cancelled' });
  expect(calls).toEqual(['read']);
});

it('coalesces concurrent sidebar and agent probes on the same connection', async () => {
  await connectPlaywright(binding, ready);
  const probe = vi.fn(ready);
  const results = await Promise.all([playwrightReady(binding, probe), playwrightReady(binding, probe)]);
  expect(results).toEqual([true, true]);
  expect(probe).toHaveBeenCalledOnce();
});

it('does not launch a bridge when the panel disconnects during the initial tab lookup', async () => {
  const tab = Promise.withResolvers<chrome.tabs.Tab>();
  const rpc = vi.fn(ready);
  const panel = new PanelBridge(rpc, () => tab.promise, () => false);
  const request = panel.connect();
  expect(panel.connecting).toBe(true);
  await expect(panel.connect()).rejects.toThrow('等待');
  await panel.cancel();
  tab.resolve({ id: binding.tabId, url: binding.origin } as chrome.tabs.Tab);
  await expect(request).rejects.toThrow('取消');
  expect(panel.connecting).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
});

it('defers access to a candidate and refuses a same-origin navigation before the first observation', async () => {
  const get = vi.fn(async () => ({ id: 3, url: binding.origin + '/other' }));
  vi.stubGlobal('chrome', { tabs: { get } });
  const candidate = candidateFor({ id: 3, url: binding.origin + '/old' } as chrome.tabs.Tab, ready);
  expect(get).not.toHaveBeenCalled();
  await expect(candidate!.bind()).rejects.toThrow('变化');
  expect(get).toHaveBeenCalledExactlyOnceWith(3);
});

it('invalidates the previous tab when the native client hands off to a new document', async () => {
  const next = { ...binding, tabId: 4, marker: crypto.randomUUID() };
  await connectPlaywright(binding, ready);
  const pending = Promise.withResolvers<{ ready: boolean }>();
  const probe = playwrightReady(binding, () => pending.promise);
  try {
    await connectPlaywright(next, ready);
    pending.resolve({ ready: true });
    expect(await probe).toBe(false);
    expect(await playwrightReady(binding, ready)).toBe(false);
    expect(await playwrightReady(next, ready)).toBe(true);
  } finally {
    await releasePlaywright(next, ready);
  }
});
