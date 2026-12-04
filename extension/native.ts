type Pending = {
  method: string;
  bridge?: { tabId: number; marker: string; origin: string };
  authorizationOpened?: boolean;
  approvalTab?: { id: number; url: string };
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class NativeClient {
  private port?: chrome.runtime.Port;
  private pending = new Map<string, Pending>();

  private async authorize(event: {
    requestId: string;
    marker: string;
    origin: string;
    url: string;
    tabId: number;
  }) {
    const request = this.pending.get(event.requestId);
    const bridge = request?.bridge;
    if (
      !request ||
      request.authorizationOpened ||
      !bridge ||
      bridge.tabId !== event.tabId ||
      bridge.marker !== event.marker ||
      bridge.origin !== event.origin
    )
      return;
    const url = new URL(event.url);
    const relay = new URL(url.searchParams.get('mcpRelayUrl') || '');
    if (
      url.protocol !== 'chrome-extension:' ||
      url.hostname !== 'mmlmfjhmonkocbjadbfplnigmagldckm' ||
      url.pathname !== '/connect.html' ||
      url.searchParams.has('token')
    )
      return;
    if (
      relay.protocol !== 'ws:' ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(relay.hostname) ||
      !relay.port ||
      !relay.pathname.startsWith('/extension/') ||
      relay.username ||
      relay.password
    )
      return;
    request.authorizationOpened = true;
    const tab = await chrome.tabs.get(bridge.tabId);
    if (
      this.pending.get(event.requestId) !== request ||
      !tab.url ||
      new URL(tab.url).origin !== bridge.origin
    )
      return;
    const approval = await chrome.tabs.create({ windowId: tab.windowId, url: url.href });
    if (approval.id !== undefined) request.approvalTab = { id: approval.id, url: url.href };
    if (this.pending.get(event.requestId) !== request) this.closeApproval(request);
  }

  private closeApproval(request: Pending) {
    const approval = request.approvalTab;
    if (!approval) return;
    void chrome.tabs.get(approval.id).then((tab) => {
      if ((tab.pendingUrl || tab.url) === approval.url) return chrome.tabs.remove(approval.id);
    }).catch(() => {});
  }

  private connect() {
    if (this.port) return this.port;
    const port = chrome.runtime.connectNative('com.tabpilot.host');
    this.port = port;
    port.onMessage.addListener((reply) => {
      if (reply?.event === 'pw.authorize') {
        void this.authorize(reply).catch(() => {});
        return;
      }
      const entry = this.pending.get(reply?.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      clearTimeout(entry.timer);
      this.closeApproval(entry);
      if (reply.ok) entry.resolve(reply.result);
      else
        entry.reject(
          Object.assign(new Error(reply.error?.message || '本机组件执行失败'), {
            code: reply.error?.code,
          }),
        );
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message || '连接中断';
      if (this.port !== port) return;
      this.port = undefined;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        this.closeApproval(entry);
        entry.reject(new Error('本机组件无法连接，请检查安装状态。' + detail));
      }
      this.pending.clear();
    });
    return port;
  }

  request<T = unknown>(
    method: string,
    params: object = {},
    timeout = method === 'pw.status' ? 1200 : method === 'model.turn' || method === 'model.summarize' ? 187_000 : 47_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error('任务已停止'));
    const port = this.connect();
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        const entry = this.pending.get(id);
        this.pending.delete(id);
        if (entry?.bridge) {
          this.closeApproval(entry);
          void this.request('pw.release', { marker: entry.bridge.marker }).catch(() => {});
        }
        reject(new Error('本机请求超时：' + method));
      }, timeout);
      const cancel = () => {
        if (method.startsWith('model.'))
          void this.request('model.cancel', { requestId: id }).catch(() => {});
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const cleanup = () => signal?.removeEventListener('abort', cancel);
      this.pending.set(id, {
        method,
        bridge: method === 'pw.connect' ? (params as Pending['bridge']) : undefined,
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
      });
      try {
        port.postMessage({ id, method, params });
      } catch (error) {
        cleanup();
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}
