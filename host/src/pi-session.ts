import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { contentText, type ImageContent } from '@earendil-works/pi-ai';
import { PiHistory } from './history.js';
import { createPiSession, reviewAnswer, type Route } from './pi-runtime.js';
import { cleanToolText } from './redaction.js';
import { resolveModel } from './pi.js';
import { HostError, string } from './validation.js';

export type { Route } from './pi-runtime.js';
type Resolve = () => Promise<Route>;
type Schema = Pick<ToolDefinition, 'name' | 'parameters' | 'description'>;
type ToolReply = { id: string; text: string; image?: string; error?: boolean };
type Event =
  | { type: 'tool'; round: number; id: string; name: string; args: unknown; revision: number }
  | { type: 'answer'; text: string; round: number }
  | { type: 'paused'; detail: string };
type Options = { instructions: string; tools: Schema[]; active: string[]; review?: boolean };

// At any time exactly one side can be waiting. A stopped prompt remembers
// its terminal event even if Chrome still holds a previously delivered tool.
type Exchange =
  | { type: 'model'; event: PromiseWithResolvers<Event> }
  | { type: 'tool'; id: string; name: string; reply: PromiseWithResolvers<ToolReply> }
  | { type: 'paused'; event: Promise<Event> };

const turnLimitMs = 300_000;
const maxRounds = 50;
const stopped = () => new HostError('SESSION_STOPPED', '本轮已停止');
const incomplete = () =>
  new HostError('MODEL_REQUEST', '模型未完成本轮请求，请检查模型权限、连接和上下文容量。');

// Pi owns generation, tool validation, tool ordering and compaction. A pending
// custom tool yields control to Chrome until its matching receipt is returned.
class Prompt {
  private session?: AgentSession;
  private readonly controller = new AbortController();
  private round = 0;
  private revision = 0;
  private sampled = 0;
  private browserUsed = false;
  private state: Exchange = { type: 'model', event: Promise.withResolvers<Event>() };
  private readonly names = new Set<string>();
  private readonly deadline = Date.now() + turnLimitMs;
  private readonly timer = setTimeout(() => this.stop('本轮已达到 5 分钟时限'), turnLimitMs);
  private readonly queued: string[] = [];

  constructor(
    private history: PiHistory,
    private id: string,
    private resolve: Resolve,
  ) {}
  private active(names: string[]) {
    // Never accept a coding-agent built-in via a dynamic allowlist.
    if (!this.session) throw stopped();
    this.session.setActiveToolsByName(names.filter((name) => this.names.has(name)));
  }
  private definition(schema: Schema): ToolDefinition {
    const { name, description, parameters } = schema;
    if (
      !/^(?:dom_|cdp_|pw_)\w+$|^(?:search_history|read_history|read_operations|read_observation|update_plan|record_outcome|report_partial_result|record_result_list)$/.test(
        name,
      )
    )
      throw new HostError('INVALID_TOOL', '不支持的扩展工具');
    this.names.add(name);
    return {
      name,
      label: name,
      description,
      parameters,
      executionMode: 'sequential',
      execute: async (id, args) => {
        if (this.state.type !== 'model' || this.round > maxRounds) throw stopped();
        if (this.sampled !== this.revision) throw new Error('用户已追加说明，旧操作未执行。');
        if (/^(dom|pw|cdp)_/.test(name)) this.browserUsed = true;
        const reply = Promise.withResolvers<ToolReply>();
        const { event } = this.state;
        this.state = { type: 'tool', id, name, reply };
        event.resolve({ type: 'tool', round: this.round, id, name, args, revision: this.sampled });
        const result = await reply.promise;
        const content: ({ type: 'text'; text: string } | ImageContent)[] = [
          { type: 'text', text: cleanToolText(result.text) },
        ];
        if (result.image) {
          const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(result.image);
          if (match) content.push({ type: 'image', mimeType: match[1], data: match[2] });
        }
        return {
          content, details: { runId: this.id }, isError: result.error,
          terminate: name === 'report_partial_result' && !result.error,
        };
      },
    };
  }

  private async run(options: Options): Promise<Event> {
    const route = await this.resolve();
    const signal = this.controller.signal;
    signal.throwIfAborted();
    const session = await createPiSession(
      this.history.dir,
      this.history.manager(this.id),
      route,
      string(options.instructions, 64000, 'instructions'),
      options.tools.map(s => this.definition(s)),
      signal,
    );
    this.session = session;
    try {
      signal.throwIfAborted();
      this.active(options.active);
      session.subscribe((event) => {
        if (event.type === 'turn_start') {
          this.sampled = this.revision;
          if (++this.round > maxRounds) void this.stop(`已达到 ${maxRounds} 次模型调用上限`);
        }
      });
      const input = this.history.getRun(this.id).input;
      const prompt = session.prompt(input, { expandPromptTemplates: false });
      for (const text of this.queued.splice(0)) await session.steer(text);
      await prompt;
      await session.waitForIdle();
      signal.throwIfAborted();
      const last = session.messages.findLast(m => m.role === 'assistant');
      if (!last || last.stopReason !== 'stop') throw incomplete();
      let answer = contentText(last.content, '\n').trim();
      if (!answer) throw incomplete();
      if (options.review && this.browserUsed) {
        // An expired optional review keeps the original answer.
        clearTimeout(this.timer);
        answer = await reviewAnswer(session, answer, this.deadline, signal);
      }
      signal.throwIfAborted();
      return { type: 'answer', text: answer, round: this.round };
    } finally {
      session.dispose();
    }
  }
  async steer(text: string) {
    if (this.controller.signal.aborted) throw stopped();
    this.revision++;
    if (this.session) await this.session.steer(text);
    else this.queued.push(text);
  }
  stop(detail = '本轮已停止', partialCallId?: unknown): Promise<Event> {
    const pending = this.state;
    if (pending.type === 'paused') return pending.event;
    clearTimeout(this.timer);
    const paused = { type: 'paused', detail } as const;
    this.controller.abort();
    if (pending.type === 'model') pending.event.resolve(paused);
    else if (pending.name === 'report_partial_result' && pending.id === partialCallId) {
      // Only the accepted partial report completes as a successful tool.
      pending.reply.resolve({ id: pending.id, text: '执行已暂停', error: false });
    } else pending.reply.reject(stopped());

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
    this.active(active);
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
      await prompt?.stop(undefined, params.partialCallId);
      this.prompts.delete(id);
      return true;
    }
    if (this.history.getRun(id).status !== 'running') throw stopped();
    if (method === 'pi.steer') {
      if (!prompt) throw stopped();
      await prompt.steer(string(params.text, 16000, 'text'));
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
