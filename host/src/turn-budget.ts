import {
  budgetStatus, initialCalls, initialTime, maxCalls, maxTime, minute, timeoutMessage, warningRatio, type BudgetSnapshot,
} from './shared/turn-budget.js';

const reserve = 2;
const progressWindow = 10;
const minimumProgress = 3;
const extendAt = 0.9;

// Charge Pi's main turns only. A receipt represents a verified change from the
// browser, never a model estimate, an intended action or a page-supplied flag.
export class TurnBudget {
  private calls = 0;
  private callLimit = initialCalls;
  private timeLimit = initialTime;
  private started = Date.now();
  private waitingSince?: number;
  private evidence = new Set<number>();
  private lastExtension = 0;
  private lastRound?: number;

  get round() { return this.calls; }
  get waiting() { return this.waitingSince !== undefined; }
  get deadline() { return this.started + this.timeLimit; }
  private get elapsed() { return (this.waitingSince ?? Date.now()) - this.started; }
  get expired() { return this.elapsed >= this.timeLimit; }
  get timeoutMessage() { return timeoutMessage(this.timeLimit); }
  // A normal answer can arrive on the last working turn. In that case
  // preserve it instead of spending a reserved closing turn on a retry.
  get canContinue() {
    return !this.waiting && !this.lastRound && this.calls < this.callLimit - reserve &&
      this.timeLimit - this.elapsed > minute;
  }

  setWaiting(waiting: boolean) {
    if (waiting === this.waiting) return;
    if (waiting) this.waitingSince = Date.now();
    else {
      this.started += Math.max(0, Date.now() - this.waitingSince!);
      this.waitingSince = undefined;
    }
  }

  // When time is scarce enter the same bounded closing phase as a depleted
  // call budget. Neither a tool result nor a confirmation can reopen that phase.
  startRound(): string | undefined {
    if (this.expired) return this.timeoutMessage;
    if (this.calls >= this.callLimit) return '已达到 ' + this.callLimit + ' 次模型调用上限，进度已保留。';
    if (this.lastRound !== undefined && this.calls >= this.lastRound) return '本轮已用完收尾次数，进度已保留。';
    if (!this.canContinue)
      this.lastRound ??= Math.min(this.callLimit, this.calls + reserve);
    this.calls++;
  }

  progress() {
    if (this.waiting || this.expired || this.lastRound || this.calls <= this.lastExtension) return;
    for (const round of this.evidence)
      if (this.calls - round >= progressWindow) this.evidence.delete(round);
    this.evidence.add(this.calls);
    if (this.evidence.size < minimumProgress) return;
    const calls = this.calls >= this.callLimit * extendAt ? Math.min(this.callLimit + 50, maxCalls) : this.callLimit;
    const time = this.elapsed >= this.timeLimit * extendAt ? Math.min(this.timeLimit + 5 * minute, maxTime) : this.timeLimit;
    if (calls !== this.callLimit || time !== this.timeLimit) {
      this.callLimit = calls;
      this.timeLimit = time;
      this.lastExtension = this.calls;
      this.evidence.clear();
    }
  }

  get snapshot(): BudgetSnapshot {
    const warning = this.calls >= this.callLimit * warningRatio || this.elapsed >= this.timeLimit * warningRatio;
    return {
      round: this.calls, callLimit: this.callLimit, timeLimitMs: this.timeLimit, deadline: this.deadline,
      phase: this.lastRound ? 'closing' : warning ? 'warning' : 'normal',
    };
  }

  allows(name: string) {
    return !this.lastRound || name === 'report_partial_result' ||
      (name === 'update_plan' && this.calls < this.lastRound);
  }

  // This notice is projected only into the next provider request, so an old
  // warning never becomes evidence or a standing instruction in a later run.
  get guidance() {
    if (this.lastRound) {
      const remaining = this.lastRound - this.calls + 1;
      return '收尾阶段，含本次最多还可调用模型 ' + remaining + ' 次。停止网页操作。' +
        (remaining > 1 ? '必要时用 update_plan 保存已核实进度和断点。' : '') +
        '已完成则直接答复，未完成用 report_partial_result 说明已核实范围、阻碍和续办位置。';
    }
    const status = budgetStatus(this.snapshot);
    if (status) return status + '。已用 ' + this.calls + ' 次。保留阶段性结果，有新进展可继续，避免重复无效操作。';
  }
}
