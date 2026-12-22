import { historyStore as db, type Run, type RunStatus } from '../history';
import type { Binding } from '../browser';
import { BrowserSession, type BrowserTarget } from './browser-session';
import { ToolDispatcher, schemas, errorText } from './tool-dispatcher';
import { instructions, type Note, type ToolRequest } from './protocol';
import type { NativeClient } from '../native';
import type { Preferences } from '../preferences';
import { budgetStatus, timeoutMessage, type BudgetSnapshot } from '../../host/src/shared/turn-budget';

export type { Binding } from '../browser';
type Next = ToolRequest | { type: 'answer'; text: string; round: number } | { type: 'paused'; detail: string };

type PartialReply = { id: string; answer: string };
type Ending =
  | { kind: 'answer'; text: string }
  | { kind: 'stop'; status: RunStatus; detail: string; partial?: PartialReply };

// One connection between the panel and a Pi prompt, including pauses for consent.
export class PiTurn {
  private budget?: BudgetSnapshot;
  private budgetNotice?: string;
  private readonly browser: BrowserSession;
  private readonly tools: ToolDispatcher;
  private readonly controller = new AbortController();
  private started = false;
  private processing?: 'model' | 'confirmation';
  private closing?: Promise<void>;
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
    this.tools = new ToolDispatcher(record, this.browser, note,
      () => this.check(), this.finish.bind(this), this.controller.signal, this.confirmation.bind(this));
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
    if (this.tools.awaiting)
      throw new Error('当前正在确认或结束，请稍后再发送。');
    this.tools.steer(text);
    if (this.started) await this.native.request('pi.steer', { runId: this.record.id, text, display: true });
    else {
      this.additions.push(text);
      await db.appendMessage(this.record.conversationId, { role: 'user', runId: this.record.id, text });
    }
    this.note({ type: 'refresh' });
    return true;
  }
  private setBudget(budget?: BudgetSnapshot) {
    this.budget = budget;
    const detail = budget && budgetStatus(budget);
    if (this.budgetNotice !== detail) {
      this.budgetNotice = detail;
      this.note({ type: 'budget', detail: detail ?? '' });
    }
  }
  private async confirmation(callId: string, waiting: boolean) {
    const budget = await this.native.request<BudgetSnapshot>('pi.confirmation', { runId: this.record.id, callId, waiting });
    this.setBudget(waiting ? undefined : budget);
  }
  private check() {
    if (this.done) throw new Error('本轮已停止');
    if (this.budget && Date.now() >= this.budget.deadline)
      throw Object.assign(new Error(timeoutMessage(this.budget.timeLimitMs)), { code: 'TURN_EXPIRED' });
  }
  private finish(status: RunStatus, detail: string, partial?: PartialReply) {
    if (this.tools.outcomes.pending && ['paused', 'failed', 'stopped'].includes(status)) {
      status = 'uncertain';
      detail = '提交已发出，结果待核对。' + detail;
    }
    return this.close({ kind: 'stop', status, detail, partial });
  }

  // Claim the end of the turn before the first journal round trip. A concurrent
  // stop or tab invalidation waits for the same commit and browser cleanup.
  private close(ending: Ending) {
    return this.closing ??= this.settle(ending);
  }

  private async settle(ending: Ending) {
    this.controller.abort();
    const id = this.record.id;
    const keepBridge = ending.kind === 'answer' || (!this.tools.inflightWrite &&
      (ending.status === 'failed' || (ending.status === 'paused' && !!ending.partial)));
    let error: string | undefined;
    try {
      if (ending.kind === 'answer') {
        const gap = this.tools.incompleteScan;
        if (this.tools.outcomes.unseen || (gap && this.tools.outcomes.pending)) {
          await db.finishWithReply(id, ending.text, { status: 'uncertain', detail: '操作结果待核对。' });
        } else if (gap) {
          await db.finishWithReply(id, ending.text, { status: 'paused', detail: gap });
        } else {
          await db.finishWithReply(id, ending.text, { status: 'completed' });
        }
      } else {
        const { status, detail, partial } = ending;
        if (this.started)
          await this.native.request('pi.stop', { runId: id, partialCallId: partial?.id, status, detail }).catch(() => {});
        if (partial) await db.finishWithReply(id, partial.answer, { status, detail });
        else await db.updateRun(id, { status, detail });
      }
    } catch (failure) {
      error = '未能确认本轮记录，请核对结果。' + errorText(failure);
      // Do not replay an answer on a lost acknowledgement. The journal rejects
      // updates to an already completed run.
      await db.updateRun(id, { status: 'uncertain', detail: error }).catch(() => {});
    } finally {
      await this.browser.release(keepBridge);
      // No drive request is waiting when a tab closes during confirmation.
      this.note({ type: 'finished', error });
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
      rawScreenshots: this.preferences.rawScreenshots === true,
    };
    this.started = true;
    this.note({ type: 'progress', detail: '正在判断下一步', round: this.tools.rounds + 1 });
    const runId = this.record.id;
    const receipt = this.tools.takeReceipt();
    const next = this.native.request<Next>('pi.next', { runId, options, active, receipt });
    const [choice] = await Promise.all([
      next,
      ...this.additions.splice(0).map(text => this.native.request('pi.steer', { runId, text })),
    ]);
    await this.tools.acknowledgeScan(receipt?.id);
    if (this.done) return;
    if (choice.type === 'paused') return this.finish('paused', choice.detail);
    if (choice.type === 'tool') {
      this.setBudget(choice.budget);
      this.check();
      return this.tools.handle(choice, active);
    }
    return this.close({ kind: 'answer', text: choice.text });
  }

  // Chrome only relays Pi's tool requests. The panel waits for confirmation
  // or the terminal event and does not schedule model requests.
  async drive() {
    if (this.processing) throw new Error('本轮仍在运行');
    while (!this.done && !this.tools.awaiting) await this.step();
    return this.state();
  }
  async step() {
    if (this.processing || this.tools.awaiting || this.done) return this.state();
    return this.process('model', () => this.receivePiEvent());
  }
  async confirm(callId: string, approved: boolean, files?: unknown) {
    if (!this.tools.matches(callId) || this.done || this.processing) throw new Error('确认已失效');
    return this.process('confirmation', () => this.tools.confirm(callId, approved, files));
  }
  private async process(phase: 'model' | 'confirmation', execute: () => Promise<void>) {
    this.processing = phase;
    try {
      await execute();
    } catch (error) {
      const expired = (error as { code?: string })?.code === 'TURN_EXPIRED';
      await this.finish(expired ? 'paused' : 'failed', errorText(error));
    } finally {
      this.processing = undefined;
    }
    return this.state();
  }
  state() {
    return { done: this.done, awaiting: this.tools.awaiting && !this.done };
  }
}
