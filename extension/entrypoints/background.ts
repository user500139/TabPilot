import { defineBackground } from 'wxt/utils/define-background';
import { bridgeFor, releaseBrowser } from '../browser';
import { candidateFor, pageOrigin, PanelBridge } from '../browser/targets';
import { historyStore as db } from '../history';
import { PiTurn } from '../agent/turn';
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
  const rpc = native.request.bind(native);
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
    const bridge = bridgeFor(tabId);
    if (bridge && bridge.origin !== origin) {
      void releaseBrowser(bridge, rpc).catch(() => {});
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
    const activeTab = async () => {
      if (windowId === undefined) throw new Error('侧栏尚未连接到浏览器窗口');
      return (await chrome.tabs.query({ active: true, windowId }))[0];
    };
    const bridge = new PanelBridge(rpc, activeTab, tabId =>
      starting || [...runs].some(item => !item.done && item.target?.tabId === tabId));
    const route = async (method: string, params: Record<string, any>) => {
      await ready;
      if (!panels.has(port)) throw new Error('侧栏已关闭');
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
        case 'pw.cancel':
          await bridge.cancel();
          return true;
        case 'pw.status':
          return bridge.status();
        case 'pw.connect':
          return bridge.connect();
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
          if (bridge.connecting) throw new Error('请先完成或取消 Playwright 连接');
          if (starting || (run && !run.done)) throw new Error('当前对话仍在运行');
          const input = messageText(params.input);
          starting = true;
          try {
            const [tab, preferences] = await Promise.all([activeTab(), readPreferences()]);
            const cid = params.conversationId || (await db.createConversation()).id;
            const target = candidateFor(tab, rpc);
            const record = await db.startRun(cid, input);
            const current = new PiTurn(record, target, native, event => {
              if (event.type === 'finished') runs.delete(current);
              if (current !== run) return;
              if (event.type === 'finished') run = undefined;
              notify(port, { ...event, runId: record.id });
            }, preferences);
            run = current;
            if (!panels.has(port)) await current.stop(true);
            else runs.add(current);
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
          if (method === 'steer') return run.steer(messageText(params.input));
          if (method === 'drive') return run.drive();
          if (method === 'confirm') return run.confirm(params.callId, params.approved === true, params.files);
          const current = run;
          await current.stop();
          return current.state();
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
      void bridge.cancel().catch(() => {});
      if (run) {
        runs.delete(run);
        void run.stop(true);
      }
    });
  });
});
