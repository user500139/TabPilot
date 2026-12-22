import { selectedFiles } from '../../browser/upload';
import { errorText, type PanelEvent } from './client';

export interface TurnView {
  id: string;
  progress: string;
  budget?: string;
  approval?: { callId: string; preview: string; upload?: boolean };
  confirming?: boolean;
  stopping?: boolean;
}

// A transition belongs to one run. Stale RPCs and events cannot replace the
// next run's card, resume its driver or report an error on its behalf.
export class ActiveTurn {
  private current?: TurnView;

  constructor(
    private client: { call(method: string, params: object): Promise<{ done: boolean } | undefined> },
    private render: (turn?: TurnView) => void,
    private error: (message: string) => void,
    private refresh: () => void,
  ) {}

  get id() { return this.current?.id; }

  private update(change: Partial<TurnView>) {
    if (!this.current) return;
    this.current = { ...this.current, ...change };
    this.render(this.current);
  }

  private finish() {
    this.current = undefined;
    this.render();
    this.refresh();
  }

  receive(event: PanelEvent) {
    if (!this.current) return;
    if (event.type === 'disconnect') {
      this.error(event.detail);
      return this.finish();
    }
    if (event.runId !== this.current.id) return;
    switch (event.type) {
      case 'budget':
        this.update({ budget: event.detail });
        break;
      case 'progress':
        this.update({ progress: '第 ' + event.round + ' 步 · ' + event.detail });
        break;
      case 'confirmation':
        this.update({
          approval: { callId: event.callId, preview: event.preview, ...(event.upload && { upload: true }) },
          progress: '等待你确认操作，执行计时已暂停',
        });
        break;
      case 'finished':
        if (event.error) this.error(event.error);
        this.finish();
    }
  }

  start(id: string) {
    this.current = { id, progress: '正在处理消息' };
    this.render(this.current);
    void this.drive(id);
  }

  private async drive(runId: string) {
    try {
      await this.client.call('drive', { runId });
    } catch (error) {
      if (this.id !== runId) return;
      this.error(errorText(error));
      this.finish();
    }
  }

  async confirm(approved: boolean, selection?: FileList | null) {
    const turn = this.current;
    if (!turn?.approval || turn.confirming || turn.stopping) return;
    const { id: runId, approval: { callId } } = turn;
    this.error('');
    this.update({ confirming: true, progress: approved ? '正在执行已确认的操作' : '正在取消操作' });
    try {
      const files = approved && turn.approval.upload ? await selectedFiles(selection ?? null) : undefined;
      if (this.id !== runId || this.current?.stopping) return;
      const state = await this.client.call('confirm', { runId, callId, approved, ...(files && { files }) });
      if (this.id !== runId || state?.done) return;
      this.update({ confirming: false, approval: undefined });
      if (!this.current?.stopping) void this.drive(runId);
    } catch (error) {
      if (this.id !== runId) return;
      this.error(errorText(error));
      this.update({ confirming: false, progress: '请核对当前操作' });
    }
  }

  async stop() {
    if (!this.current || this.current.stopping) return;
    const runId = this.current.id;
    this.update({ stopping: true });
    try {
      await this.client.call('stop', { runId });
    } catch (error) {
      if (this.id !== runId) return;
      this.error(errorText(error));
      this.update({ stopping: false });
    }
  }
}
