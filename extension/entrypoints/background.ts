import { defineBackground } from 'wxt/utils/define-background';
import { bindTab, connectPlaywright, pageRevision, playwrightReady, releaseBrowser, releasePlaywright } from '../browser';
import { historyStore as db } from '../history';
import { AgentRun, type Binding } from '../agent/run';
import { NativeClient } from '../native';

export default defineBackground(() => {
  const ready = db.recoverInterruptedTasks();
  const native = new NativeClient();
  const panels = new Set<chrome.runtime.Port>();
  const runs = new Set<AgentRun>();
  // Only an explicit Playwright connection needs to keep a page binding between tasks.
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
        void run.stop(true, '目标页已关闭或跨站，请在目标网页重新发送任务。');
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
    let run: AgentRun | undefined;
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
            tasks: await db.listTasks(params.id),
          };
        case 'start': {
          if (pendingBridge) throw new Error('请先完成或取消 Playwright 连接');
          if (starting || (run && !run.done)) throw new Error('当前任务仍在进行');
          if (typeof params.goal !== 'string' || !params.goal.trim() || params.goal.length > 16000)
            throw new Error('目标应在 1 至 16000 个字符内');
          starting = true;
          try {
            const tab = await activeTab();
            const cid = params.conversationId || (await db.createConversation()).id;
            const origin = pageOrigin(tab);
            const task = await db.createTask(cid, origin ? tab!.id! : -(1 + (windowId ?? 0)), params.goal.trim());
            let binding: Binding | undefined;
            try {
              if (origin) {
                binding = await bindingFor(tab!);
                const current = await activeTab();
                if (current?.id !== tab!.id || pageOrigin(current) !== origin)
                  throw new Error('发送期间当前网页已变化，请在目标页重新发送。');
              }
            } catch (error) {
              await db.updateTask(task.id, { status: 'failed', detail: String(error) });
              throw error;
            }
            run = new AgentRun(task, binding, native, send);
            runs.add(run);
            try {
              await db.appendMessage(cid, { role: 'user', taskId: task.id, text: task.goal });
              if (!panels.has(port)) await run.stop(true);
            } catch (error) {
              await run.stop(true);
              throw error;
            }
            return { taskId: task.id, conversationId: cid };
          } finally {
            starting = false;
          }
        }
        case 'step':
        case 'confirm':
        case 'stop': {
          if (!run || params.taskId !== run.task.id) throw new Error('当前侧栏未绑定此任务');
          const current = run;
          try {
            if (method === 'step') return await current.step();
            if (method === 'confirm')
              return await current.confirm(params.callId, params.approved === true);
            await current.stop();
            return current.state();
          } finally {
            if (current.done) {
              runs.delete(current);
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
