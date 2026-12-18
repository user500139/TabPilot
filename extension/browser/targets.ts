import {
  bindTab, bridgeFor, connectPlaywright, playwrightReady, releaseBrowser, releasePlaywright, renewBinding,
  type Binding, type HostRpc,
} from './index';

export function pageOrigin(tab?: chrome.tabs.Tab) {
  if (!tab?.url || !/^https?:\/\//.test(tab.url)) return '';
  const url = new URL(tab.url);
  if (url.hostname === 'chromewebstore.google.com'
    || (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))) return '';
  return url.origin;
}

// Keep the candidate selected when the user sent the message. A later tab
// switch must never redirect an operation to the newly active document.
export function candidateFor(tab: chrome.tabs.Tab | undefined, rpc: HostRpc) {
  const origin = pageOrigin(tab);
  const tabId = tab?.id;
  if (!origin || tabId === undefined) return;
  const url = tab?.url;
  return {
    tabId, origin,
    async bind() {
      const current = await chrome.tabs.get(tabId);
      if (current.url !== url || pageOrigin(current) !== origin)
        throw new Error('选定网页已变化，请在目标页重新发消息。');
      const existing = bridgeFor(tabId);
      if (existing) {
        if (existing.origin === origin && await renewBinding(existing).catch(() => false)) return existing;
        await releaseBrowser(existing, rpc).catch(() => {});
      }
      return bindTab(tabId, origin);
    },
  };
}

// One request per panel. Cancellation also covers the asynchronous tab lookup
// and document binding that happen before the native approval dialog opens.
type ConnectionRequest = { cancelled: boolean; binding?: Binding };
export class PanelBridge {
  private pending?: ConnectionRequest;

  constructor(
    private rpc: HostRpc,
    private activeTab: () => Promise<chrome.tabs.Tab | undefined>,
    private busy: (tabId: number) => boolean,
  ) {}

  get connecting() { return !!this.pending; }

  async status() {
    const tab = await this.activeTab();
    if (tab?.id === undefined || !pageOrigin(tab)) return false;
    const bridge = bridgeFor(tab.id);
    return !!bridge && await playwrightReady(bridge, this.rpc);
  }

  async cancel() {
    const request = this.pending;
    if (!request) return;
    request.cancelled = true;
    if (request.binding) await releasePlaywright(request.binding, this.rpc);
  }

  async connect() {
    if (this.pending) throw new Error('请等待当前操作结束');
    const request: ConnectionRequest = { cancelled: false };
    this.pending = request;
    try {
      const target = candidateFor(await this.activeTab(), this.rpc);
      if (request.cancelled) throw new Error('Playwright 连接已取消');
      if (!target) throw new Error('请打开普通 HTTP/HTTPS 网页');
      if (this.busy(target.tabId)) throw new Error('请等待当前操作结束');
      const binding = await target.bind();
      if (request.cancelled) throw new Error('Playwright 连接已取消');
      request.binding = binding;
      await connectPlaywright(binding, this.rpc);
      return true;
    } finally {
      this.pending = undefined;
    }
  }
}
