import { isClickTool } from '../browser/effects';
import { observedLines, type WriteObservationStatus } from '../browser/write-observation';
import type { ClickTarget, PageObservation } from '../browser/page';
import { canonicalJson } from '../history/action-descriptor';

const LIMIT = 3;
type Args = Record<string, unknown>;
type Point = { x: number; y: number };
export type Operation = { key: string; page: string; ref?: string; name: string; label?: string; uncertain?: boolean };
type Wait = { baseline: number; text: string };
export type Progress = {
  outcome: 'progress' | 'navigated' | 'expectation_unmet' | 'unchanged' | 'changed';
  count?: number;
  evidence?: string;
  warning?: boolean;
  blocked?: boolean;
};
type Attempt = { operation: Operation; misses: number; unchanged: number; waits: Wait[]; before: PageObservation };

export function eventKey(page: string, name: string, args: Args) {
  const { waitForText, confirmBeforeAction, externalEffect, ...effect } = args;
  return canonicalJson([page, name, effect]);
}

function matchingLines(page: PageObservation, text: string) {
  return observedLines(page).filter(line => line.includes(text)).length;
}

function controlState(page: PageObservation, ref?: string) {
  const control = ref && page.controls.find(item => item.ref === ref);
  return control ? [control.checked, control.pressed, control.selected, control.expanded, control.value] : undefined;
}

function observedProgress(op: Operation, before: PageObservation, after: PageObservation) {
  if (op.name === 'dom_scroll') {
    if (before.scrollY !== after.scrollY || before.scrollX !== after.scrollX) return '页面滚动位置已变化';
    if (before.scrollAreas?.some(a => after.scrollAreas?.some(b => a.target === b.target && (a.top !== b.top || a.left !== b.left))))
      return '区域滚动位置已变化';
  }
  const a = controlState(before, op.ref);
  const b = controlState(after, op.ref);
  if (a && b && canonicalJson(a) !== canonicalJson(b)) return '目标控件状态已变化';
}

// One detector per run. Intervening tools never erase another operation's evidence.
export class RepetitionDetector {
  private failures = new Map<string, Map<string, number>>();
  private blocks = new Map<string, { reason: string; page?: string }>();
  private attempts = new Map<string, Attempt>();
  private points = new Map<string, Point[]>();
  private recentReads: { round: number; key: string; result: string }[] = [];

  private routes: string[] = [];

  resetRoutes() { this.routes = []; }

  // Ignore transient document IDs, refs and pageVisit. Distinguish different
  // records, tabs, form values and changing results even on the same SPA route.
  navigation(before: PageObservation, after: PageObservation, target?: ClickTarget) {
    const identity = (page: PageObservation) => [
      page.url, page.title, page.text, page.tables?.map(t => t.rows.map(r => r.cells)), page.scrollX, page.scrollY, page.scrollAreas?.map(a => [a.label, a.left, a.maxLeft, a.top, a.max]),
      page.controls.map(c => [c.label, c.rowHint, c.href, c.checked, c.pressed, c.selected, c.expanded, c.value]),
    ];
    this.routes.push(JSON.stringify([identity(before), target?.label, target?.rowHint, identity(after)]));
    this.routes = this.routes.slice(-12);
    for (let length = 1; length <= 4; length++) {
      const last = this.routes.slice(-length);
      const matches = (offset: number) => last.every((key, i) => key === this.routes.at(i - length * offset));
      if (matches(2)) return matches(3) ? 3 : 2;
    }
    return 1;
  }

  // Repeated identical reads may be legitimate polling. In a 20-round window
  // they produce a recovery hint, while writes with a missed expectation can be blocked.
  unchangedRead(round: number, key: string, observation: PageObservation) {
    this.recentReads = this.recentReads.filter(read => round - read.round < 20);
    const result = canonicalJson(observation);
    this.recentReads.push({ round, key, result });
    const count = this.recentReads.filter(read => read.key === key && read.result === result).length;
    return { count, warning: count >= LIMIT };
  }

  get hasBlock() { return this.blocks.size > 0; }
  // Keys contain form values and other arguments. Only expose the display text.
  get activeBlockReasons() { return [...this.blocks.values()].map(block => block.reason); }
  blocked(key: string) { return this.blocks.get(key)?.reason; }
  pending(key: string) { return this.attempts.has(key); }

  failure(key: string, code: string | undefined, message: string, description: string, page?: string) {
    const reasons = this.failures.get(key) ?? new Map<string, number>();
    const error = canonicalJson([code, message]);
    const count = (reasons.get(error) ?? 0) + 1;
    reasons.set(error, count);
    this.failures.set(key, reasons);
    if (count >= LIMIT) this.blocks.set(key, {
      page, reason: `${description}，同一操作因相同错误累计失败 ${count} 次，已停止重试`,
    });
    return count;
  }

  succeeded(key: string) {
    this.failures.delete(key);
    this.blocks.delete(key);
  }

  operation(page: string, name: string, args: Args, before?: PageObservation, target?: ClickTarget): Operation {
    const ref = target?.ref ?? (typeof args.ref === 'string' ? args.ref : undefined);
    if (!ref || !isClickTool(name))
      return { page, name, ref, key: eventKey(page, name, args) };

    // Different query/form values give the same button a different job.
    const fields = before?.controls.filter(c => c.value !== undefined).map(c => [c.role, c.label, c.value]);
    const object = canonicalJson([page, target?.stableId ?? ref, fields]);
    let region: number | undefined;
    if (target?.point) {
      const point = target.point;
      const anchors = this.points.get(object) ?? [];
      region = anchors.findIndex(anchor => Math.hypot(anchor.x - point.x, anchor.y - point.y) <= 5);
      if (region < 0) region = anchors.push(point) - 1;
      this.points.set(object, anchors);
    }
    return { page, name, ref, label: target?.label, uncertain: target?.uncertain, key: canonicalJson([['cdp_double_click','cdp_right_click'].includes(name) ? name : 'click', object, region]) };
  }

  expectations(operation: Operation | undefined, requested: string[]) {
    const previous = operation && this.attempts.get(operation.key);
    return previous ? [...new Set([...previous.waits.map(w => w.text), ...requested])] : requested;
  }

  private clearAttempt(key: string) {
    this.attempts.delete(key);
    this.blocks.delete('progress:' + key);
  }
  progressBlock(key: string) { return this.blocked('progress:' + key); }

  // A later observation can supply the evidence missing at the end of the original wait.
  observe(page: string, after: PageObservation) {
    const resolved: string[] = [];
    for (const [key, block] of this.blocks) {
      if (block.page && block.page !== page) this.blocks.delete(key);
    }
    for (const [key, attempt] of this.attempts) {
      if (attempt.operation.page !== page) {
        this.clearAttempt(key);
        continue;
      }
      const match = attempt.waits.find(w => matchingLines(after, w.text) > w.baseline);
      const change = match?.text ?? observedProgress(attempt.operation, attempt.before, after);
      if (change) {
        resolved.push(change);
        this.clearAttempt(key);
      }
    }
    return resolved;
  }

  afterWrite(
    op: Operation,
    before: PageObservation,
    after: PageObservation,
    status: WriteObservationStatus,
    expected: string[],
    round?: number,
  ): Progress {
    const change = observedProgress(op, before, after);
    if (status === 'matched' || change) {
      this.clearAttempt(op.key);
      return { outcome: 'progress', evidence: change };
    }
    const attempt: Attempt = this.attempts.get(op.key) ?? { operation: op, misses: 0, unchanged: 0, waits: [], before };
    const waits = expected.map(text => text.trim()).filter(Boolean);
    for (const text of waits) {
      if (!attempt.waits.some(w => w.text === text))
        attempt.waits.push({ text, baseline: matchingLines(before, text) });
    }
    if (attempt.waits.some(w => matchingLines(after, w.text) > w.baseline)) {
      this.clearAttempt(op.key);
      return { outcome: 'progress' };
    }
    if (status === 'timed_out' || attempt.waits.length) {
      attempt.misses++;
      this.attempts.set(op.key, attempt);
      if (attempt.misses >= LIMIT && !op.uncertain) {
        const label = op.label || before.controls.find(c => c.ref === op.ref)?.label || op.ref;
        const action = [round && `第 ${round} 轮`, op.name, label?.slice(0, 80)].filter(Boolean).join(' · ');
        this.blocks.set('progress:' + op.key, {
          page: op.page, reason: `${action}，同一操作累计 ${attempt.misses} 次未观察到预期结果，已停止重试`,
        });
      }
      return {
        outcome: 'expectation_unmet',
        count: attempt.misses,
        warning: !!op.uncertain && attempt.misses >= LIMIT,
        blocked: !!this.progressBlock(op.key),
      };
    }
    // Without an explicit expectation identical observations are only a warning:
    // canvas pixels or other unobserved state may have changed.
    if (canonicalJson(before) === canonicalJson(after)) {
      attempt.unchanged++;
      this.attempts.set(op.key, attempt);
      return { outcome: 'unchanged', count: attempt.unchanged, warning: attempt.unchanged >= LIMIT };
    }
    this.clearAttempt(op.key);
    return { outcome: 'changed' };
  }
}
