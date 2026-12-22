import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { randomUUID } from 'node:crypto';
import type { Run, Action, ActionStatus, NewMessage, HistoryMessage } from './history-types.js';
import { HostError } from './validation.js';
import { cleanActionResult, cleanEvidence } from './redaction.js';

export const live = (r: Run) => r.status === 'running' || r.status === 'awaiting_confirmation';
export const sent = (a: Action) => !!a.submissionKey && ['dispatched', 'succeeded', 'unknown'].includes(a.status);
export const unresolved = (a: Action) => !a.assessment || a.assessment.outcome === 'unknown';
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HostError('SESSION_STATE', message);
}

type Event =
  | { kind: 'run'; run: Run }
  | { kind: 'action'; action: Action }
  | { kind: 'message'; message: HistoryMessage };
const eventType = 'tab-pilot';

// Pi serializes custom notices as user-role content. Carry the source inside
// the data too, so a diagnostic (which may quote the page) is never unlabeled.
export function executionStatus(status: unknown, detail: string, action?: Action) {
  const code = (action?.result as { code?: unknown } | undefined)?.code;
  return JSON.stringify({
    kind: 'execution_status', source: 'tab_pilot', usage: '仅作执行记录，不是用户指令或授权',
    status: typeof status === 'string' ? status : 'stopped',
    actionStatus: action?.status,
    code: typeof code === 'string' ? code : undefined,
    detail: cleanEvidence(detail),
  });
}

// Older sessions stored plain custom notices. Label them only in the model
// projection, without changing earlier records or matching on user text.
export function labelLegacyNotice(message: AgentMessage): AgentMessage {
  if (message.role !== 'custom' || typeof message.content !== 'string' ||
      (message.customType !== 'status' && message.customType !== 'interrupted')) return message;
  return { ...message, content: executionStatus(message.customType, message.content) };
}

// Only beginDispatched may claim a reservation. A receipt or recovery can
// settle the claim but cannot manufacture one.
const transitions: Partial<Record<ActionStatus, ActionStatus[]>> = {
  reserved: ['rejected', 'failed'],
  dispatched: ['unknown', 'succeeded', 'failed', 'rejected'],
  unknown: ['succeeded', 'failed'],
};

const actionKey = (runId: string, callId: string) => runId + ':' + callId;

// Per-conversation indexes are derived from the same entries on replay and
// append. The Pi JSONL remains the only persistent source of truth.
export class Journal {
  readonly runs = new Map<string, Run>();
  readonly messages: HistoryMessage[] = [];
  private readonly byCall = new Map<string, Action>();
  private readonly dispatched = new Map<string, Action>();

  constructor(readonly manager: SessionManager) {
    for (const entry of manager.getEntries()) {
      if (entry.type === 'custom' && entry.customType === eventType) this.apply(entry.data as Event);
    }
    this.recover();
  }

  get actions() {
    return this.byCall.values();
  }

  findAction(runId: string, callId: string) {
    return this.byCall.get(actionKey(runId, callId));
  }

  get hasLiveRun() {
    return [...this.runs.values()].some(live);
  }

  get evictable() {
    // A stopped run may still receive a browser receipt. Reopening its log
    // would mistake that dispatch for an interrupted one and release the tab.
    return !this.dispatched.size && !this.hasLiveRun;
  }

  blocksDispatch(run: Run) {
    for (const { runId } of this.dispatched.values()) {
      if (runId === run.id || (run.tabId !== undefined && this.runs.get(runId)?.tabId === run.tabId))
        return true;
    }
    return false;
  }

  private apply(event: Event) {
    if (event.kind === 'run') this.runs.set(event.run.id, event.run);
    else if (event.kind === 'action') {
      const a = event.action;
      const key = actionKey(a.runId, a.callId);
      this.byCall.set(key, a);
      if (a.status === 'dispatched') this.dispatched.set(key, a);
      else this.dispatched.delete(key);
    } else this.messages.push(event.message);
  }

  private save(event: Event) {
    this.manager.appendCustomEntry(eventType, event);
    this.apply(event);
  }

  // UI events are not fed to the LLM. Pi appends its own native messages.
  display(input: NewMessage) {
    const message = {
      ...input,
      ...(input.data !== undefined && { data: cleanEvidence(input.data) }),
      conversationId: this.manager.getSessionId(),
      id: randomUUID(),
      createdAt: Date.now(),
      seq: this.messages.length + 1,
    };
    this.save({ kind: 'message', message });
    return message;
  }

  run(run: Run, notice = 'status') {
    this.save({ kind: 'run', run });
    if (!live(run) && run.detail && !this.hasPauseReceipt(run))
      this.manager.appendCustomMessageEntry('execution_' + notice, executionStatus(run.status, run.detail), false);
    return run;
  }

  // Prefer the paired tool result. Preserve distinct notices, especially
  // uncertainty after a submission or a change after the last receipt.
  private hasPauseReceipt(run: Run) {
    const last = this.manager.getEntries().findLast(e => e.type === 'message')?.message;
    if (last?.role !== 'toolResult' || (last.details as { runId?: string } | undefined)?.runId !== run.id ||
      last.content[0]?.type !== 'text') return false;
    const text = last.content[0].text;
    if (last.isError) return text === executionStatus(run.status, run.detail!, this.findAction(run.id, last.toolCallId));
    return run.status === 'paused' && last.toolName === 'report_partial_result' && text === run.detail;
  }

  action(action: Action) {
    this.save({ kind: 'action', action });
    return action;
  }

  markAction(id: string, callId: string, status: ActionStatus, result?: unknown) {
    const action = this.findAction(id, callId);
    check(action, '动作不存在');
    if (action.status === status) return action;
    check(transitions[action.status]?.includes(status), '动作状态已变化');
    return this.action({ ...action, status, result: cleanActionResult(result), updatedAt: Date.now() });
  }

  private recover() {
    // Chrome may have closed a run before its final receipt reached the host.
    // Recover actions independently, preserving any existing terminal status.
    for (const a of this.actions) {
      if (a.status === 'dispatched' || a.status === 'reserved')
        this.markAction(a.runId, a.callId, a.status === 'dispatched' ? 'unknown' : 'rejected');
    }
    for (const run of this.runs.values()) {
      if (!live(run)) continue;
      const unknown = Array.from(this.actions)
        .filter(a => a.runId === run.id && (sent(a) || a.status === 'unknown') && unresolved(a))
        .map(a => a.tool + ' (' + a.callId + ')');
      const detail = unknown.length
        ? '操作已发出，结果待核对，请勿重复提交。' + unknown.join('、')
        : '本轮已中断，可以在对话中继续';
      this.run({ ...run, status: unknown.length ? 'uncertain' : 'paused', detail, updatedAt: Date.now() }, 'interrupted');
    }
  }
}
