import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { contentText, type ImageContent } from '@earendil-works/pi-ai';
import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { PiHistory } from './history.js';
import { executionStatus } from './journal.js';
import { localFailure } from './local-llm.js';
import { createPiSession, reviewAnswer, type Route } from './pi-runtime.js';
import { cleanToolText } from './redaction.js';
import { resolveModel } from './pi.js';
import { HostError, string } from './validation.js';
import { TurnBudget } from './turn-budget.js';
import type { BudgetSnapshot } from './shared/turn-budget.js';
import { ScopeReview, type ScopeHint } from './scope-review.js';

export type { Route } from './pi-runtime.js';
type Resolve = () => Promise<Route>;
type Schema = Pick<ToolDefinition, 'name' | 'parameters' | 'description'>;
type ToolReply = { id: string; text: string; image?: string; error?: boolean; progress?: true; review?: ScopeHint };
type Event =
  | { type: 'tool'; round: number; id: string; name: string; args: unknown; revision: number;
      budget: BudgetSnapshot; reviewed?: true }
  | { type: 'answer'; text: string; round: number }
  | { type: 'paused'; detail: string };
type Options = { instructions: string; tools: Schema[]; active: string[]; review?: boolean; rawScreenshots?: boolean };

// At any time exactly one side can be waiting. A stopped prompt remembers
// its terminal event even if Chrome still holds a previously delivered tool.
type Exchange =
  | { type: 'model'; event: PromiseWithResolvers<Event> }
  | { type: 'tool'; id: string; name: string; reply: PromiseWithResolvers<ToolReply> }
  | { type: 'paused'; event: Promise<Event> };

const stopped = () => new HostError('SESSION_STOPPED', '本轮已停止');
const incomplete = () =>
  new HostError('MODEL_REQUEST', '模型未完成本轮请求，请检查模型权限、连接和上下文容量。');

// Pi owns generation, tool validation, tool ordering and compaction. A pending
// custom tool yields control to Chrome until its matching receipt is returned.
class Prompt {
  private session?: AgentSession;
  private readonly controller = new AbortController();
  private readonly budget = new TurnBudget();
  private readonly scope = new ScopeReview();
  private revision = 0;
  // The first user message is revision zero. Only a user message actually
  // consumed by Pi advances the sample, including a restarted review.
  private sampled = -1;
  private browserUsed = false;
  private state: Exchange = { type: 'model', event: Promise.withResolvers<Event>() };
  private readonly names = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly queued: string[] = [];
  private steering = Promise.resolve();
  private reviewing?: AbortController;
  private finished = false;

  constructor(
    private history: PiHistory,
    private id: string,
    private resolve: Resolve,
  ) {}
  private scheduleTimeout() {
    clearTimeout(this.timer);
    if (!this.budget.waiting)
      this.timer = setTimeout(() => this.stop(this.budget.timeoutMessage), this.budget.deadline - Date.now());
  }

  // Journal and clock transition together, only for the call currently held
  // by Chrome. A stale card cannot suspend or resume another tool's budget.
  confirmation(callId: unknown, waiting: unknown) {
    if (this.state.type !== 'tool' || this.state.id !== callId || typeof waiting !== 'boolean' ||
        waiting === this.budget.waiting)
      throw new HostError('INVALID_RECEIPT', '确认已失效');
    if (this.budget.expired) throw new HostError('TURN_EXPIRED', this.budget.timeoutMessage);
    this.history.updateRun(this.id, waiting
      ? { status: 'awaiting_confirmation', detail: '等待用户确认操作' }
      : { status: 'running', detail: '' }, waiting ? 'running' : 'awaiting_confirmation');
    this.budget.setWaiting(waiting);
    this.scheduleTimeout();
    return this.budget.snapshot;
  }

  private active(names: string[]) {
    // Never accept a coding-agent built-in via a dynamic allowlist.
    if (!this.session) throw stopped();
    this.session.setActiveToolsByName(names.filter((name) => this.names.has(name)));
    return this.session.getActiveToolNames();
  }
  private definition(schema: Schema, strict: boolean, rawScreenshots: boolean): ToolDefinition {
    const { name, description, parameters } = schema;
    if (
      !/^(?:dom_|cdp_|pw_)\w+$|^(?:search_history|read_history|read_operations|read_observation|read_result_range|update_plan|record_outcome|report_partial_result|record_result_list)$/.test(
        name,
      )
    )
      throw new HostError('INVALID_TOOL', '不支持的扩展工具');
    this.names.add(name);
    const validator = compile(parameters, { formats });
    return {
      name,
      label: name,
      description,
      parameters,
      ...(strict && { constrainedSampling: { type: 'json_schema' as const, strict: 'require' as const } }),
      // Pi's subsequent parser coerces strings, numbers and null. Validate the
      // provider's original values first, before even a confirmation can run.
      prepareArguments(args) {
        if (!validator.check(args)) {
          const issue = validator.errors(args)[0];
          throw new Error('工具参数不符合声明，未执行。请修正 ' + (issue.path || '参数') + '：' + issue.message);
        }
        return args;
      },
      executionMode: 'sequential',
      execute: async (id, args) => {
        if (this.state.type !== 'model') throw stopped();
        if (!this.budget.allows(name)) throw new Error('已进入收尾阶段，请直接答复或报告部分结果。');
        if (this.sampled !== this.revision) throw new Error('用户已追加说明，旧操作未执行。');
        if (/^(dom|pw|cdp)_/.test(name)) this.browserUsed = true;
        const reply = Promise.withResolvers<ToolReply>();
        const { event } = this.state;
        this.state = { type: 'tool', id, name, reply };
        event.resolve({ type: 'tool', round: this.budget.round, id, name, args, revision: this.sampled,
          budget: this.budget.snapshot, ...(this.scope.takeReviewed() && { reviewed: true }) });
        const result = await reply.promise;
        const content: ({ type: 'text'; text: string } | ImageContent)[] = [
          { type: 'text', text: cleanToolText(result.text) },
        ];
        if (result.image) {
          const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(result.image);
          if (match) content.push({ type: 'image', mimeType: match[1], data: match[2] });
        }
        return {
          content, details: { runId: this.id, ...(result.image && { rawScreenshot: rawScreenshots }) },
          isError: result.error,
          terminate: this.controller.signal.aborted || (name === 'report_partial_result' && !result.error),
        };
      },
    };
  }

  private async run(options: Options): Promise<Event> {
    const route = await this.resolve();
    const signal = this.controller.signal;
    const rawScreenshots = options.rawScreenshots === true;
    signal.throwIfAborted();
    const session = await createPiSession(
      this.history.dir,
      this.history.manager(this.id),
      route,
      string(options.instructions, 64000, 'instructions'),
      options.tools.map(s => this.definition(s, route.model.api === 'openai-responses', rawScreenshots)),
      signal,
      this.budget,
      this.scope,
      rawScreenshots,
    );
    this.session = session;
    try {
      signal.throwIfAborted();
      this.active(options.active);
      session.subscribe((event) => {
        if (event.type === 'message_start' && event.message.role === 'user') this.sampled++;
        if (event.type === 'turn_start') {
          const reason = this.budget.startRound();
          if (reason) void this.stop(reason);
        }
      });
      let input = this.history.getRun(this.id).input;
      for (;;) {
        const prompt = session.prompt(input, { expandPromptTemplates: false });
        for (const text of this.queued.splice(0)) await session.steer(text);
        await prompt;
        await session.waitForIdle();
        await this.steering;
        signal.throwIfAborted();
        if (session.pendingMessageCount) this.queued.unshift(...session.clearQueue().steering);
        const last = session.messages.findLast(m => m.role === 'assistant');
        if (!last || last.stopReason !== 'stop') throw localFailure(last) ?? incomplete();
        let answer = contentText(last.content, '\n').trim();
        if (!answer) throw incomplete();
        if (!this.queued.length && options.review && this.browserUsed && this.budget.snapshot.phase !== 'closing') {
          // Expiry alone keeps the candidate. New input invalidates the review
          // and must start a prompt because Pi's agent loop is already idle.
          clearTimeout(this.timer);
          this.reviewing = new AbortController();
          answer = await reviewAnswer(session, answer, this.budget.deadline,
            AbortSignal.any([signal, this.reviewing.signal]));
          this.reviewing = undefined;
        }
        signal.throwIfAborted();
        const addition = this.queued.shift();
        if (!addition) return { type: 'answer', text: answer, round: this.budget.round };
        const manager = session.sessionManager;
        const candidate = manager.getEntries().findLast(e => e.type === 'message' && e.message.role === 'assistant');
        if (candidate) manager.appendContextEdit(candidate.id, null);
        session.refreshContext();
        input = addition;
        this.scheduleTimeout();
      }
    } finally {
      this.finished = true;
      session.dispose();
    }
  }
  async steer(text: string) {
    if (this.controller.signal.aborted || this.finished) throw stopped();
    this.revision++;
    this.scope.clear();
    const session = this.session;
    if (session && !this.reviewing) {
      this.steering = this.steering.then(async () => { await session.steer(text); });
      await this.steering;
    } else {
      this.queued.push(text);
      this.reviewing?.abort();
    }
  }
  stop(detail = '本轮已停止', partialCallId?: unknown, status?: unknown): Promise<Event> {
    const pending = this.state;
    if (pending.type === 'paused') return pending.event;
    clearTimeout(this.timer);
    this.scope.clear();
    const paused = { type: 'paused', detail } as const;
    this.controller.abort();
    if (pending.type === 'model') pending.event.resolve(paused);
    else if (pending.name === 'report_partial_result' && pending.id === partialCallId) {
      // Only the accepted partial report completes as a successful tool.
      pending.reply.resolve({ id: pending.id, text: '执行已暂停', error: false });
    } else {
      let action = this.history.listActions(this.id).find(action => action.callId === pending.id);
      // Stopping at the review card cannot leave an executable reservation.
      // Never settle a dispatched action here. Its browser result may still arrive.
      if (action?.status === 'reserved')
        action = this.history.markAction(this.id, pending.id, 'rejected', { dispatched: false });
      const text = executionStatus(status, detail, action);
      pending.reply.resolve({ id: pending.id, text, error: true });
    }

    // A stop and a late receipt share the same terminal event. Wait for Pi
    // to persist the tool cancellation, but never wait on a slow provider.
    const idle = this.session?.abort().catch(() => {});
    const event = pending.type === 'tool' && idle ? idle.then(() => paused) : Promise.resolve(paused);
    this.state = { type: 'paused', event };
    return event;
  }

  start(options: Options): Promise<Event> {
    if (this.state.type !== 'model') throw stopped();
    const initial = this.state.event.promise;
    this.scheduleTimeout();
    void this.run(options)
      .then(
        value => {
          if (this.state.type === 'model') this.state.event.resolve(value);
        },
        error => {
          if (this.state.type === 'model') this.state.event.reject(error instanceof HostError ? error : incomplete());
        },
      )
      .finally(() => clearTimeout(this.timer));
    return initial;
  }

  resume(receipt?: ToolReply, active: string[] = []): Promise<Event> {
    const pending = this.state;
    if (pending.type === 'paused') return pending.event;
    if (pending.type === 'model') throw new HostError('SESSION_BUSY', '当前请求仍在处理');
    if (!receipt || pending.id !== receipt.id) throw new HostError('INVALID_RECEIPT', '工具回执已失效');
    if (this.budget.waiting) throw new HostError('SESSION_BUSY', '等待用户确认操作');
    if (this.budget.expired) return this.stop(this.budget.timeoutMessage);
    if (receipt.progress === true && !receipt.error && /^(dom|pw|cdp)_/.test(pending.name)) {
      const deadline = this.budget.deadline;
      this.budget.progress();
      if (this.budget.deadline !== deadline) this.scheduleTimeout();
    }
    const available = this.active(active);
    this.scope.offer(this.sampled === this.revision ? receipt.review : undefined, available);
    const event = Promise.withResolvers<Event>();
    this.state = { type: 'model', event };
    pending.reply.resolve(receipt);
    return event.promise;
  }
}

const methods = [
  'createConversation',
  'listConversations',
  'listMessages',
  'listRuns',
  'startRun',
  'updateRun',
  'getRun',
  'appendMessage',
  'finishWithReply',
  'listActions',
  'readHistory',
  'searchHistory',
  'reserveAction',
  'hasPriorSubmission',
  'hasObservedUrl',
  'beginDispatched',
  'markAction',
  'recentSubmissions',
  'recordAssessment',
  'observation',
  'reading',
] as const;
export class PiService {
  private prompts = new Map<string, Prompt>();
  readonly history: PiHistory;
  constructor(
    root: string,
    profile: string,
    private resolve: Resolve = resolveModel,
  ) {
    this.history = new PiHistory(root, profile);
  }
  async request(method: string, params: Record<string, unknown>) {
    if (method === 'pi.history') {
      const name = methods.find((name) => name === params.name);
      if (!name || !Array.isArray(params.args)) throw new HostError('INVALID_METHOD', '未知对话请求');
      return Reflect.apply(this.history[name], this.history, params.args);
    }
    const id = string(params.runId, 64, 'runId');
    let prompt = this.prompts.get(id);
    if (method === 'pi.stop') {
      await prompt?.stop(typeof params.detail === 'string' ? params.detail : undefined,
        params.partialCallId, params.status);
      this.prompts.delete(id);
      return true;
    }
    if (method === 'pi.confirmation') {
      if (!prompt) throw stopped();
      return prompt.confirmation(params.callId, params.waiting);
    }
    if (this.history.getRun(id).status !== 'running') throw stopped();
    if (method === 'pi.steer') {
      if (!prompt) throw stopped();
      const text = string(params.text, 16000, 'text');
      await prompt.steer(text);
      if (params.display === true)
        this.history.appendMessage(this.history.getRun(id).conversationId, { role: 'user', runId: id, text });
      return true;
    }
    if (method !== 'pi.next') throw new HostError('INVALID_METHOD', '未知对话请求');
    const options = params.options as Options | undefined;
    // Reject a stale or duplicate request before it can take ownership of
    // another request's cancellation or cleanup.
    let pending: Promise<Event>;
    if (options && !prompt) {
      prompt = new Prompt(this.history, id, this.resolve);
      this.prompts.set(id, prompt);
      pending = prompt.start(options);
    } else if (!options && prompt) {
      pending = prompt.resume(params.receipt as ToolReply, params.active as string[]);
    } else throw stopped();
    try {
      const event = await pending;
      if (event.type !== 'tool') this.prompts.delete(id);
      return event;
    } catch (error) {
      await prompt.stop();
      this.prompts.delete(id);
      throw error;
    }
  }
  shutdown() {
    for (const prompt of this.prompts.values()) void prompt.stop();
  }
}
