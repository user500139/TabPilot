import { defineBackground } from 'wxt/utils/define-background';
import { bindTab, connectPlaywright, pageRevision, playwrightReady, releaseBrowser, releasePlaywright } from '../browser';
import { historyStore as db } from '../history';
import { PiTurn, type Binding } from '../agent/turn';
import { NativeClient } from '../native';
import { readPreferences } from '../preferences';

function messageText(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 16000)
    throw new Error('消息应在 1 至 16000 个字符内');
  return input.trim();
}

export default defineBackground(() => {
  const native = new NativeClient();
  db.connect(native);
  const ready = chrome.storage.local.get('piProfile').then(async ({ piProfile }) => {
    native.profile = typeof piProfile === 'string' ? piProfile : crypto.randomUUID();
    if (!piProfile) await chrome.storage.local.set({ piProfile: native.profile });
  });
  const panels = new Set<chrome.runtime.Port>();
  const runs = new Set<PiTurn>();
  // Only an explicit Playwright connection needs to keep a page binding between runs.
  const bridges = new Map<number, Binding>();
  function pageOrigin(tab?: chrome.tabs.Tab) {
    if (!tab?.url || !/^https?:\/\//.test(tab.url)) return '';
    const url = new URL(tab.url);
    if (url.hostname === 'chromewebstore.google.com'
      || (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))) return '';
    return url.origin;
  }
  async function bindingFor(tab: chrome.tabs.Tab) {
    const existing = bridges.get(tab.id!);
    if (existing) {
      if (existing.origin === pageOrigin(tab) && await pageRevision(existing).catch(() => undefined))
        return existing;
      bridges.delete(existing.tabId);
      await releaseBrowser(existing, native.request.bind(native)).catch(() => {});
    }
    return bindTab(tab.id!, pageOrigin(tab));
  }
  const notify = (port: chrome.runtime.Port, event: object) => {
    if (panels.has(port)) {
      try {
        port.postMessage({ event });
      } catch {
        /* panel closed */
      }
    }
  };
  chrome.action.onClicked.addListener((tab) => {
    void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  });
  function tabChanged(tabId: number, origin?: string) {
    for (const run of runs) {
      if (!run.done && run.target?.tabId === tabId && run.target.origin !== origin)
        run.invalidateTarget();
    }
    const bridge = bridges.get(tabId);
    if (bridge && bridge.origin !== origin) {
      bridges.delete(tabId);
      void releaseBrowser(bridge, native.request.bind(native)).catch(() => {});
    }
  }
  chrome.tabs.onRemoved.addListener((id) => tabChanged(id));
  chrome.tabs.onUpdated.addListener((id, changes, tab) => {
    if (changes.url || changes.status === 'complete') tabChanged(id, pageOrigin(tab));
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (
      port.name !== 'tab-pilot-panel' ||
      port.sender?.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('sidepanel.html')
    ) {
      port.disconnect();
      return;
    }
    panels.add(port);
    let run: PiTurn | undefined;
    let windowId: number | undefined;
    let starting = false;
    let pendingBridge: Binding | undefined;
    const activeTab = async () => {
      if (windowId === undefined) throw new Error('侧栏尚未连接到浏览器窗口');
      return (await chrome.tabs.query({ active: true, windowId }))[0];
    };
    const send = (event: Record<string, unknown>) => notify(port, event);
    const route = async (method: string, params: Record<string, any>) => {
      await ready;
      switch (method) {
        case 'hello':
          if (!Number.isInteger(params.windowId)) throw new Error('未知的浏览器窗口');
          windowId = params.windowId;
          return true;
        case 'target': {
          if (run && !run.done) return { tabId: run.target?.tabId, origin: run.target?.origin || '' };
          const tab = await activeTab();
          return { tabId: tab?.id, origin: pageOrigin(tab) };
        }
        case 'pw.cancel': {
          if (pendingBridge) await releasePlaywright(pendingBridge, (m, p) => native.request(m, p));
          return true;
        }
        case 'pw.status':
        case 'pw.connect': {
          const tab = await activeTab();
          if (tab?.id === undefined || !pageOrigin(tab)) {
            if (method === 'pw.status') return false;
            throw new Error('请打开普通 HTTP/HTTPS 网页');
          }
          if (method === 'pw.status') {
            const bridge = bridges.get(tab.id);
            return !!bridge && await playwrightReady(bridge, (m, p) => native.request(m, p));
          }
          if (starting || pendingBridge || [...runs].some((item) => item.target?.tabId === tab.id && !item.done))
            throw new Error('请等待当前操作结束');
          const binding = await bindingFor(tab);
          pendingBridge = binding;
          try {
            await connectPlaywright(binding, (m, p) => native.request(m, p));
            bridges.set(binding.tabId, binding);
            return true;
          } finally {
            pendingBridge = undefined;
          }
        }
        case 'config.status':
          return native.request('config.status', {});
        case 'config.save':
          return native.request('config.save', {
            apiKey: params.apiKey,
            model: params.model,
            keySource: params.keySource,
          });
        case 'conversations':
          return db.listConversations();
        case 'create':
          return db.createConversation();
        case 'transcript':
          return {
            messages: await db.listMessages(params.id),
            runs: await db.listRuns(params.id),
          };
        case 'start': {
          if (pendingBridge) throw new Error('请先完成或取消 Playwright 连接');
          if (starting || (run && !run.done)) throw new Error('当前对话仍在运行');
          const input = messageText(params.input);
          starting = true;
          try {
            const [tab, preferences] = await Promise.all([activeTab(), readPreferences()]);
            const cid = params.conversationId || (await db.createConversation()).id;
            const origin = pageOrigin(tab);
            // Keep only a candidate. No page script, snapshot or tab lock until a tool is used.
            const target = origin && tab?.id !== undefined ? {
              tabId: tab.id,
              origin,
              bind: async () => {
                const current = await chrome.tabs.get(tab.id!);
                if (pageOrigin(current) !== origin || current.url !== tab.url)
                  throw new Error('选定网页已变化，请在目标页重新发消息。');
                return bindingFor(current);
              },
            } : undefined;
            const record = await db.startRun(cid, input);
            run = new PiTurn(record, target, native, send, preferences);
            if (!panels.has(port)) await run.stop(true);
            else runs.add(run);
            return { runId: record.id, conversationId: cid };
          } finally {
            starting = false;
          }
        }
        case 'steer':
        case 'drive':
        case 'confirm':
        case 'stop': {
          if (!run || params.runId !== run.record.id) throw new Error('当前侧栏未绑定此轮对话');
          const current = run;
          try {
            if (method === 'steer') return await current.steer(messageText(params.input));
            if (method === 'drive') return await current.drive();
            if (method === 'confirm')
              return await current.confirm(params.callId, params.approved === true);
            await current.stop();
            return current.state();
          } finally {
            if (current.done) {
              runs.delete(current);
              if (run === current) run = undefined;
              send({ type: 'tabChanged' });
            }
          }
        }
        default:
          throw new Error('未知操作');
      }
    };
    port.onMessage.addListener((request) => {
      if (typeof request?.id !== 'string') return;
      void route(request.method, request.params || {}).then(
        (value) => {
          if (panels.has(port)) port.postMessage({ id: request.id, value });
        },
        (error) => {
          if (panels.has(port))
            port.postMessage({
              id: request.id,
              error: error instanceof Error ? error.message : String(error),
            });
        },
      );
    });
    port.onDisconnect.addListener(() => {
      panels.delete(port);
      if (pendingBridge) void releasePlaywright(pendingBridge, (m, p) => native.request(m, p)).catch(() => {});
      if (run) {
        runs.delete(run);
        void run.stop(true);
      }
    });
  });
});
