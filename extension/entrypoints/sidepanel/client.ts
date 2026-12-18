import type { TurnEvent } from '../../agent/protocol';

export type PanelEvent = (TurnEvent & { runId: string }) | { type: 'disconnect'; detail: string };

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export class PanelClient {
  windowId?: number;
  private connection?: Promise<chrome.runtime.Port>;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onEvent: (event: PanelEvent) => void = () => {};

  private async connect() {
    const port = chrome.runtime.connect({ name: 'tab-pilot-panel' });
    port.onMessage.addListener((reply) => {
      if (reply.event) {
        this.onEvent(reply.event);
        return;
      }
      const req = this.pending.get(reply.id);
      if (!req) return;
      this.pending.delete(reply.id);
      if (reply.error) req.reject(new Error(reply.error));
      else req.resolve(reply.value);
    });
    port.onDisconnect.addListener(() => {
      this.connection = undefined;
      const error = new Error(chrome.runtime.lastError?.message || '后台连接已中断，请核对执行状态。');
      this.pending.forEach((req) => req.reject(error));
      this.pending.clear();
      this.onEvent({ type: 'disconnect', detail: error.message });
    });
    await this.post(port, 'hello', { windowId: this.windowId });
    return port;
  }

  async call<T = any>(method: string, params: object = {}): Promise<T> {
    const port = await (this.connection ??= this.connect());
    return this.post<T>(port, method, params);
  }

  private post<T>(port: chrome.runtime.Port, method: string, params: object): Promise<T> {
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        port.postMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}
