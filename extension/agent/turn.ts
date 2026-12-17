import { historyStore as db, type Run, type RunStatus } from '../history';
import type { Binding } from '../browser';
import { BrowserSession, type BrowserTarget } from './browser-session';
import { ToolDispatcher, schemas, errorText, type Note, type ToolRequest } from './tool-dispatcher';
import { instructions } from './protocol';
import type { NativeClient } from '../native';
import type { Preferences } from '../preferences';

export type { Binding } from '../browser';
type Next = ToolRequest | { type: 'answer'; text: string; round: number } | { type: 'paused'; detail: string };

// One connection between the panel and a Pi prompt, including pauses for consent.
export class PiTurn {
  private readonly deadline = Date.now() + 300_000;
  private readonly browser: BrowserSession;
  private readonly tools: ToolDispatcher;
  private readonly controller = new AbortController();
  private started = false;
  private accepting = true;
  private busy = false;
  private additions: string[] = [];

  constructor(
    readonly record: Run,
    target: BrowserTarget | Binding | undefined,
    private native: NativeClient,
    private note: Note,
    private preferences: Partial<Preferences> = {},
  ) {
    this.browser = new BrowserSession(record, target, (method, params) => native.request(method, params),
      this.controller.signal, () => this.note({ type: 'target' }), preferences.rawScreenshots);
    this.tools = new ToolDispatcher(record, this.browser, note, !!preferences.reviewActions,
      () => this.check(), this.finish.bind(this), this.controller.signal);
  }
  get done() {
    return this.controller.signal.aborted;
  }
  get target() {
    return this.browser.target;
  }
  invalidateTarget() {
    if (this.browser.attached) void this.stop(true, '目标页已关闭或跨站，请在目标网页重新发消息。');
    else this.browser.invalidate();
  }
  async steer(text: string) {
    this.check();
    if (!this.accepting || this.tools.awaiting)
      throw new Error('当前正在确认或结束，请稍后再发送。');
    this.tools.steer(text);
    await db.appendMessage(this.record.conversationId, { role: 'user', runId: this.record.id, text });
    if (this.started) await this.native.request('pi.steer', { runId: this.record.id, text });
    else this.additions.push(text);
    this.note({ type: 'refresh' });
    return true;
  }
  private check() {
    if (this.done) throw new Error('本轮已停止');
    if (Date.now() >= this.deadline) throw new Error('本轮已达到 5 分钟时限');
  }
  private async finish(status: RunStatus, detail: string, partialReply?: string) {
    if (this.tools.outcomes.pending && ['paused', 'failed', 'stopped'].includes(status)) {
      status = 'uncertain';
      detail = '提交已发出，结果待核对。' + detail;
    }
    if (this.done) return;
    this.controller.abort();
    if (this.started) await this.native.request('pi.stop', { runId: this.record.id }).catch(() => {});
    try {
      if (partialReply && (status === 'paused' || status === 'uncertain')) {
        await db.finishWithReply(this.record.id, partialReply, { status, detail });
      } else {
        await db.updateRun(this.record.id, { status, detail });
      }
    } finally {
      const keepBridge = !this.tools.inflightWrite && (status === 'failed' || (status === 'paused' && !!partialReply));
      await this.browser.release(keepBridge);
      this.note({ type: 'refresh' });
    }
  }
  async stop(pause = false, reason?: string) {
    const unknown = this.tools.inflightWrite;
    await this.finish(
      unknown ? 'uncertain' : pause ? 'paused' : 'stopped',
      reason ||
        (unknown
          ? '操作已发出，结果待核对。'
          : pause
            ? '执行已暂停，继续前请核对当前页面。'
            : '用户已停止本轮执行。'),
    );
  }

  private async receivePiEvent() {
    this.check();
    if (!this.started) await this.tools.initialize();
    const active = await this.tools.active();
    this.check();
    const options = this.started ? undefined : {
      instructions, tools: schemas, active, review: !!this.preferences.reviewAnswers,
    };
    this.started = true;
    this.note({ type: 'progress', detail: '正在判断下一步', round: this.tools.rounds + 1 });
    const runId = this.record.id;
    // v0.6.2 treats a missing history field as permission to archive live text.
    // New hosts ignore this constant and sanitize the actual receipt themselves.
    const receipt = this.tools.receipt && {
      ...this.tools.receipt, history: '请升级 Tab Pilot 本机组件至 v0.6.3 或更新版本。',
    };
    const next = this.native.request<Next>('pi.next', { runId, options, active, receipt });
    this.tools.receipt = undefined;
    const [choice] = await Promise.all([
      next,
      ...this.additions.splice(0).map(text => this.native.request('pi.steer', { runId, text })),
    ]);
    if (this.done) return;
    if (choice.type === 'tool') this.check();
    if (choice.type === 'paused') return this.finish('paused', choice.detail);
    if (choice.type === 'tool') return this.tools.handle(choice, active);
    this.accepting = false;
    await db.finishWithReply(this.record.id, choice.text, this.tools.outcomes.unseen
      ? { status: 'uncertain', detail: '操作后未取得网页观察，结果待核对。' }
      : { status: 'completed' });
    this.controller.abort();
    await this.browser.release(true);
    this.note({ type: 'refresh' });
  }
  // Chrome only relays Pi's tool requests. The panel waits for confirmation
  // or the terminal event and does not schedule model requests.
  async drive() {
    if (this.busy) throw new Error('本轮仍在运行');
    while (!this.done && !this.tools.awaiting) await this.step();
    return this.state();
  }
  async step() {
    if (this.busy || this.tools.awaiting || this.done) return this.state();
    this.busy = true;
    try {
      await this.receivePiEvent();
    } catch (error) {
      await this.finish('failed', errorText(error));
    } finally {
      this.busy = false;
    }
    return this.state();
  }
  async confirm(callId: string, approved: boolean) {
    if (!this.tools.matches(callId) || this.done || this.busy) throw new Error('确认已失效');
    this.accepting = false;
    this.busy = true;
    try {
      await this.tools.confirm(callId, approved);
    } catch (error) {
      await this.finish('failed', errorText(error));
    } finally {
      this.accepting = true;
      this.busy = false;
    }
    return this.state();
  }
  state() {
    return { done: this.done, awaiting: this.tools.awaiting && !this.done };
  }
}
