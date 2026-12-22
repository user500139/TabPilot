import { historyStore as db, type Action, type Assessment, type Run } from '../history';

type Entry = {
  runId: string;
  callId: string;
  tool: string;
  siteKey?: string;
  status: Action['status'];
  browserStatus?: string;
  summary?: string;
  outcome?: Assessment['outcome'];
  observedBy?: string;
};

/**
 * Short names are local to a run. Models never choose a database key or
 * manufacture an observation ID. Observations establish provenance only.
 */
export class Outcomes {
  private entries = new Map<string, Entry>();

  constructor(private run: Run) {}

  async load() {
    const previous = await db.recentSubmissions(this.run.conversationId);
    for (const action of previous) this.add(action);
  }

  add(action: Action) {
    const actionId = 'A' + (this.entries.size + 1);
    this.entries.set(actionId, {
      runId: action.runId, callId: action.callId, tool: action.tool,
      siteKey: action.siteKey, status: action.status, outcome: action.assessment?.outcome,
      browserStatus: (action.result as { browserStatus?: string } | undefined)?.browserStatus,
      summary: (action.result as {summary?: string} | undefined)?.summary?.slice(0, 240),
    });
    return actionId;
  }

  // Called only after a page observation or screenshot has succeeded. A new
  // dispatch cannot reuse an observation made before the dispatch.
  observed(callId: string) {
    for (const entry of this.entries.values()) {
      if (!entry.siteKey || entry.siteKey === this.run.siteKey) entry.observedBy = callId;
    }
  }

  get pending() {
    return [...this.entries.values()].some(entry =>
      entry.runId === this.run.id && (!entry.outcome || entry.outcome === 'unknown'));
  }

  get unseen() {
    return [...this.entries.values()].some(entry => entry.runId === this.run.id && !entry.observedBy);
  }

  get canAssess() {
    return [...this.entries.values()].some(entry => entry.observedBy);
  }

  describe() {
    return Array.from(this.entries, ([actionId, entry]) => ({
      actionId,
      source: entry.runId === this.run.id ? '本轮' : '先前对话轮次',
      tool: entry.tool,
      dispatch: entry.status,
      browserStatus: entry.browserStatus,
      summary: entry.summary,
      outcome: entry.outcome ?? 'unknown',
      observedThisRun: !!entry.observedBy,
    }));
  }

  async assess(args: Record<string, unknown>) {
    const entry = typeof args.actionId === 'string' && this.entries.get(args.actionId);
    if (!entry || !entry.observedBy) throw new Error('请先观察该操作之后的网页，使用本轮提供的动作编号');
    const outcome = args.outcome;
    if (outcome !== 'confirmed' && outcome !== 'failed' && outcome !== 'unknown')
      throw new Error('无效的操作结果');
    await db.recordAssessment(this.run.conversationId, entry.runId, entry.callId, {
      runId: this.run.id, observedBy: entry.observedBy, outcome,
    });
    entry.outcome = outcome;
    return { actionId: args.actionId, outcome };
  }
}
