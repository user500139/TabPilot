import { historyStore as db, type Run, type RunStatus } from '../history';
import { readOperations } from '../history/operations';
import { eventKey, RepetitionDetector, type Operation, type Progress } from './repetition';
import { Observations } from './observations';
import { Outcomes } from './outcomes';
import { browserTools, isWriteTool, type PageObservation, type ClickTarget, type ClickReceipt, type ScrollReceipt, type Binding } from '../browser';
import { BrowserSession, authorization, type Authorization, type BrowserTarget } from './browser-session';
import { NativeClient } from '../native';
import type { Preferences } from '../preferences';
import {
  checkedList,
  instructions,
  historyTools,
  observationTool,
  planTool,
  listTool,
  partialResultTool,
  assessmentTool,
} from './protocol';

export type { Binding } from '../browser';
type Call = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  eventKey: string;
  operation?: Operation;
  clickTarget?: ClickTarget;
  revision: number;
};
type Pending = { call: Call } & Authorization;
type Note = (event: Record<string, unknown>) => void;
const MAX_ROUNDS = 50;
const browserToolNames = new Set(browserTools.map((tool) => tool.name));

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function codeOf(error: unknown) {
  return (error as { code?: string })?.code;
}
function compact(value: unknown, limit = 12000) {
  const text = JSON.stringify(value) ?? '';
  return text.length > limit ? text.slice(0, limit) + ' …（已截短）' : text;
}

function pageForPrompt(observation: PageObservation, goal: string) {
  const limit = 20000;
  const full = JSON.stringify(observation);
  if (full.length <= limit) return full;
  // Custom controls follow native controls in the observation. Reserve room for
  // the requested record before a long list of unrelated buttons fills the budget.
  const { controls, rows, ...page } = observation;
  const relevant = (control: PageObservation['controls'][number]) =>
    [control.label, ...(control.rowHint?.split(' · ') ?? [])].some(s => s.length > 1 && goal.includes(s));
  const ranked = [...controls].sort((a, b) => Number(relevant(b)) - Number(relevant(a)));
  const preview: PageObservation = { ...page, truncated: true, controls: [], rows: [] };
  let remaining = limit - JSON.stringify(preview).length;
  for (const item of ranked) {
    const size = JSON.stringify(item).length + 1;
    if (size > remaining) continue;
    preview.controls.push(item);
    remaining -= size;
  }
  for (const row of rows ?? []) {
    const size = JSON.stringify(row).length + 1;
    if (size > remaining) break;
    preview.rows!.push(row);
    remaining -= size;
  }
  return JSON.stringify(preview);
}

export class AgentRun {
  private rounds = 0;
  private readonly deadline = Date.now() + 300_000;
  private observations = new Observations();
  private progressNote = '';
  private evidence = '';
  private page = '';
  private rows = new Map<string, { label: string; value: string; url: string }>();
  private browser: BrowserSession;
  private plan: string[] = [];
  private started = false;
  private revision = 0;
  private text: string;
  private receipt?: { id: string; text: string; history: string; image?: string; error: boolean };
  private additions: string[] = [];
  private outcomes: Outcomes;
  private accepting = true;
  private currentObservation?: PageObservation;
  private controller = new AbortController();
  private trace: string[] = [];
  private repetition = new RepetitionDetector();
  private pending?: Pending;
  private busy = false;
  private revoked = false;
  private inflightWrite = false;
  private lastList?: ReturnType<typeof checkedList>;

  constructor(
    readonly record: Run,
    target: BrowserTarget | Binding | undefined,
    private native: NativeClient,
    private note: Note,
    private preferences: Partial<Preferences> = {},
  ) {
    this.text = record.input;
    this.outcomes = new Outcomes(record);
    this.browser = new BrowserSession(record, target, (method, params) => native.request(method, params),
      this.controller.signal, () => this.note({ type: 'target' }), preferences.rawScreenshots);
  }
  get done() {
    return this.revoked;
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
    if (!this.accepting || this.pending || this.rounds >= MAX_ROUNDS)
      throw new Error('当前正在确认或结束，请稍后再发送。');
    this.browser.interruptActivation();
    this.revision++;
    await db.appendMessage(this.record.conversationId, { role: 'user', runId: this.record.id, text });
    this.text += '\n' + text;
    if (this.started) await this.native.request('pi.steer', { runId: this.record.id, text });
    else this.additions.push(text);
    this.repetition.resetRoutes();
    this.browser.rememberUrls(text);
    this.note({ type: 'refresh' });
    return true;
  }
  private check() {
    if (this.revoked) throw new Error('本轮已停止');
    if (Date.now() >= this.deadline) throw new Error('本轮已达到 5 分钟时限');
  }
  private async finish(status: RunStatus, detail: string, partialReply?: string) {
    if (this.outcomes.pending && ['paused', 'failed', 'stopped'].includes(status)) {
      status = 'uncertain';
      detail = '提交已发出，结果待核对。' + detail;
    }
    if (this.revoked) return;
    this.revoked = true;
    this.controller.abort();
    if (this.started) await this.native.request('pi.stop', { runId: this.record.id }).catch(() => {});
    this.pending = undefined;
    try {
      if (partialReply && (status === 'paused' || status === 'uncertain')) {
        await db.finishWithReply(this.record.id, partialReply, { status, detail }, this.lastList);
      } else {
        await db.updateRun(this.record.id, { status, detail });
      }
    } finally {
      const keepBridge = !this.inflightWrite && (status === 'failed' || (status === 'paused' && !!partialReply));
      await this.browser.release(keepBridge);
      this.note({ type: 'refresh' });
    }
  }
  async stop(pause = false, reason?: string) {
    const unknown = this.inflightWrite;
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
  private pageScope(observation = this.currentObservation) {
    return this.browser.scope(observation);
  }
  private rememberObservation(observation: PageObservation) {
    for (const evidence of this.repetition.observe(this.pageScope(observation), observation))
      this.trace.push('后续观察已核实先前操作的进展：' + evidence);
    this.currentObservation = observation;
    const id = this.observations.observe(observation);
    this.page = pageForPrompt(observation, this.text);
    this.evidence = (this.evidence + '\n' + this.page).slice(-80000);
    for (const item of observation.rows || []) this.rows.set(item.url, item);
    for (const control of observation.controls || []) if (control.href) this.browser.remember(control.href);
    return id;
  }
  private async refreshPage() {
    this.rememberObservation(await this.browser.read());
  }
  private trackFailure(name: string, code?: string) {
    if (code !== 'executor_unavailable' && code !== 'unavailable') return;
    this.browser.disable(name);
    this.trace.push('上一执行器不可用，该操作没有派发。请在可用工具中选择另一种方式完成它。');
  }
  private failureResult(call: Call, error: unknown) {
    const control = this.currentObservation?.controls.find(c => c.ref === call.args.ref);
    return { summary: errorText(error), code: codeOf(error),
      ...(control && { target: { role: control.role, label: control.label } }) };
  }
  private reportFailure(call: Call, message: string, code?: string) {
    const ref = call.operation?.ref ?? (typeof call.args.ref === 'string' ? call.args.ref.slice(0, 100) : '');
    const control = this.currentObservation?.controls.find((item) => item.ref === ref);
    const target = [(call.operation?.label || control?.label)?.slice(0, 80), ref].filter(Boolean).join(' ');
    const line = [call.name, target, message.slice(0, 250)].filter(Boolean).join(' · ');
    const key = call.operation?.key ?? call.eventKey;
    const page = browserToolNames.has(call.name) ? this.pageScope() : undefined;
    const count = this.repetition.failure(key, code, message, `第 ${this.rounds} 轮 · ${line}`, page);
    const failure = `第 ${this.rounds} 轮失败（累计 ${count} 次） ${line}`;
    this.trace.push(failure);
    const reason = this.repetition.blocked(key);
    if (reason) {
      this.trace.push(reason + '。请选择其他操作；没有可行路径时使用 report_partial_result 说明阻塞。');
    }
    this.feedback(call, {
      error: message, code, target, failureCount: count, retryBlocked: !!reason,
    });
  }
  private feedback(call: Call, result: unknown, image?: string) {
    const payload = result as { error?: string; code?: string; summary?: string; data?: {observationId?: number}; progress?: unknown };
    const observed = payload.data?.observationId;
    const notices = this.trace.splice(0);
    const common = { ...payload, ...(notices.length && { notices }),
      ...(this.outcomes.canAssess && { outcomes: this.outcomes.describe() }) };
    const text = JSON.stringify({ ...common, ...(observed && { page: JSON.parse(this.page) }) });
    const history = browserToolNames.has(call.name)
      ? JSON.stringify({ summary: payload.summary, error: payload.error, code: payload.code, progress: payload.progress,
          notices: notices.map(line => line.replace(/\br-[a-zA-Z0-9-]{8,80}\b/g, '[历史控件]')), ...(observed && { historicalPage: this.observations.read(observed) }) })
      : JSON.stringify(common);
    this.receipt = { id: call.id, text, history, image, error: !!payload.error };
  }
  private async superseded(call: Call) {
    if (call.revision === this.revision) return false;
    await db.markAction(this.record.id, call.id, 'rejected', { summary: '用户追加了说明，旧操作未派发' });
    this.feedback(call, { error: '用户追加了说明，上一次建议的操作没有派发。' });
    return true;
  }
  private async dispatch(call: Call, approval?: string, submissionKey?: string, repeat = false) {
    this.check();
    const { id, name, args } = call;
    if (await this.superseded(call)) return;
    if (!(await db.beginDispatched(this.record.id, id, submissionKey, repeat))) {
      this.check();
      await db.markAction(this.record.id, id, 'rejected');
      this.reportFailure(call, '不可重复派发，请读取网页或历史核对先前结果。');
      return;
    }
    let image: string | undefined;
    let data: unknown;
    let summary = name;
    let attempted = false;
    let cycle = 0;
    let progress: Progress | undefined;
    let receipt: ClickReceipt | undefined;
    let observationId: number | undefined;
    let scroll: Omit<ScrollReceipt, 'target'> | undefined;
    const click = call.clickTarget;
    const target = () => click && ({ ref: click.ref, role: click.role, label: click.label, ...receipt });
    try {
      this.check();
      if (await this.superseded(call)) return;
      this.check();
      if (name === 'read_operations') {
        const prior = await readOperations(db, this.record, args.messageId, args.step);
        if ('historicalPage' in prior && typeof prior.historicalPage === 'object') {
          this.evidence = (this.evidence + '\n' + compact(prior.historicalPage, 16000)).slice(-80000);
        }
        data = prior;
        summary = '已回读历史操作，当前网页未改变';
      } else if (name === 'search_history') {
        if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('缺少搜索词');
        const matches = await db.searchHistory(this.record.conversationId, args.query, 8);
        data = { matches, note: '以下为匹配摘录。引用原话前通过 read_history 回读命中的消息。' };
      } else if (name === 'read_history') {
        if (!Array.isArray(args.message_ids) || !args.message_ids.every((id) => typeof id === 'string'))
          throw new Error('无效的消息编号');
        const messages = await db.readHistory(this.record.conversationId, args.message_ids, 1);
        for (const msg of messages) if (msg.role === 'user') this.browser.rememberUrls(msg.text);
        data = messages;
      } else if (name === observationTool.name) {
        data = this.observations.read(args.observationId);
        // A recovered list can be recorded even after the rolling evidence window has moved on.
        this.evidence = (this.evidence + '\n' + compact(data, 16000)).slice(-80000);
        summary = '已回读历史观察 ' + args.observationId + '，当前页面未改变';
      } else if (name === assessmentTool.name) {
        data = await this.outcomes.assess(args);
        summary = '已记录模型对操作结果的判断';
      } else if (name === planTool.name) {
        if (!Array.isArray(args.steps) || args.steps.length > 12 ||
            !args.steps.every(item => typeof item === 'string' && item.trim() && item.length <= 300))
          throw new Error('请提供至多 12 个简短步骤');
        if (args.progress !== undefined) {
          if (typeof args.progress !== 'string' || args.progress.length > 3000)
            throw new Error('进度笔记最多 3000 字符');
          this.progressNote = args.progress;
        }
        this.plan = args.steps;
        data = { steps: this.plan, progress: this.progressNote };
        summary = '更新了本轮计划，剩余 ' + this.plan.length + ' 步';
        this.note({ type: 'progress', detail: this.plan[0] || '已完成计划', round: this.rounds });
      } else if (name === 'record_result_list') {
        this.lastList = checkedList(args.items, this.evidence);
        data = this.lastList;
        await db.appendMessage(this.record.conversationId, {
          role: 'tool',
          runId: this.record.id,
          callId: id,
          text: '网页候选列表（未逐项核验详情）',
          data,
        });
      } else {
        this.inflightWrite = isWriteTool(name);
        attempted = true;
        const expected = this.repetition.expectations(call.operation, (args.waitForText as string[] | undefined) ?? []);
        const { result, after, followed } = await this.browser.execute(
          name, args, approval, click?.ref, this.currentObservation, expected,
        );
        ({ summary, image, data, receipt } = result);
        if (submissionKey) summary = '已派发一次，请根据后续观察判断实际结果。';
        if (name === 'dom_observe' || name === 'cdp_find_clickables') {
          const observation = data as PageObservation;
          observationId = this.rememberObservation(observation);
          data = { observationId };
          const { count, warning } = this.repetition.unchangedRead(this.rounds, eventKey(this.pageScope(), name, args), observation);
          if (warning) summary += `；近 20 轮已读到相同结果 ${count} 次，请核查操作目标或换一种方式`;
        }
        if (after) {
          const { observation, status, evidence } = after;
          if (!submissionKey && call.operation && this.currentObservation) {
            const samePage = call.operation.page === this.pageScope(observation);
            progress = samePage
              ? this.repetition.afterWrite(call.operation, this.currentObservation, observation, status, expected, this.rounds)
              : { outcome: 'navigated' };
          }
          if (progress?.outcome === 'navigated' && this.currentObservation)
            cycle = this.repetition.navigation(this.currentObservation, observation, click);
          else this.repetition.resetRoutes();
          const pageChanged = this.currentObservation
            ? JSON.stringify(this.currentObservation) !== JSON.stringify(observation)
            : undefined;
          observationId = this.rememberObservation(observation);
          if (status === 'matched') {
            this.trace.push('网页出现预期文字 ' + evidence.join(' ').slice(0, 400));
          }
          const control = name === 'dom_fill' || name === 'dom_select'
            ? observation.controls.find((control) => control.ref === args.ref)
            : undefined;
          if (name === 'dom_scroll') {
            const { target: _handle, ...receipt } = data as ScrollReceipt;
            scroll = receipt;
          }
          data = {
            observationId, action: data,
            dispatched: (data as { dispatched?: boolean } | undefined)?.dispatched ?? true, pageChanged,
            observation: {
              status,
              evidence,
              ...(control && { field: { label: control.label, value: control.value } }),
            },
          };
          const outcome = status === 'matched' ? '已观察到预期文字'
            : status === 'timed_out' ? '等待到期，未观察到指定的新文字'
            : '已读取操作后的页面';
          summary = submissionKey || name === 'dom_fill' ? summary + ' ' + outcome : outcome;
          if (scroll) {
            summary = scroll.moved
              ? `实际滚动 ${scroll.moved}px（${scroll.before} → ${scroll.after}，最大 ${scroll.max}）`
              : `未移动（位置 ${scroll.after}，最大 ${scroll.max}），请检查滚动区域和边界`;
          }
          if (followed) summary = '已切换到此操作打开的同源新标签页。' + summary;
        }
      }
      if (click) {
        const label = '「' + (click.label || click.ref) + '」';
        const actual = receipt?.actual ? '「' + receipt.actual.label + '」' : '其他元素';
        const hit = receipt?.delivery === 'matched' ? '点击命中' + label
          : receipt?.delivery === 'different' ? '预检目标为' + label + '，实际命中' + actual + '，请重新观察'
          : name === 'cdp_click' ? '预检目标为' + label + '，实际命中未确认'
          : '已向' + label + '发出点击';
        summary = hit + '。' + summary;
      }
      if (progress?.outcome === 'expectation_unmet') {
        summary += `；同一操作未达预期累计 ${progress.count} 次`;
        if (progress.blocked) summary += '，已停止重试，请换用其他操作或报告进展';
        else summary += '，请核对目标和所在行，尝试其他入口';
      } else if (progress?.evidence) {
        summary += '；' + progress.evidence;
      } else if (progress?.warning) {
        summary += '；该操作多次得到相同页面观察，请核查目标或换一种方式';
      }
      if (cycle >= 2)
        summary += '；检测到重复跳转，未见新结果。请回读原列表并切换到其他对象或入口';
      const saved = await db.markAction(this.record.id, id, 'succeeded', {
        ...(observationId && { observationId }),
        ...(name === planTool.name && { note: { progress: this.progressNote, steps: this.plan } }),
        ...(scroll && { scroll }),
        summary, ...(click && { target: target() }), ...(progress && { progress, targetRef: call.operation?.ref }),
      });
      const actionId = submissionKey ? this.outcomes.add(saved) : undefined;
      if (isWriteTool(name) || name === 'dom_observe' || name === 'cdp_find_clickables' || image)
        this.outcomes.observed(id);
      this.repetition.succeeded(call.eventKey);
      if (call.operation) this.repetition.succeeded(call.operation.key);
      this.feedback(call, { summary, actionId, target: click && { ...target(), rowHint: click.rowHint }, data, progress }, image);
    } catch (error) {
      const code = codeOf(error);
      const message = errorText(error);
      if (code === 'cancelled' && await this.superseded(call)) return;
      if (name === 'dom_fill' && (code === 'edit_blocked' || code === 'edit_unverified' || code === 'unknown_result')) {
        const reason = code === 'edit_blocked' ? '填写已暂停' : '填写结果待核对';
        const detail = reason + '。' + message + '。本次填写未执行发送或提交。';
        await db.markAction(this.record.id, id, code === 'edit_blocked' ? 'failed' : 'unknown', { summary: detail });
        await this.finish('paused', detail);
        return;
      }
      const unknown =
        attempted &&
        isWriteTool(name) &&
        (code === 'unknown_result' || code === 'origin_changed' || code === 'stale_document');
      const failed = await db.markAction(this.record.id, id, unknown ? 'unknown' : 'failed', {
        ...this.failureResult(call, error), ...(click && { target: target() }),
      });
      this.reportFailure(call, message, code);
      if (!unknown) this.trackFailure(name, code);
      if (unknown && submissionKey && code === 'unknown_result' && !this.revoked) {
        this.outcomes.add(failed);
        this.page = '';
        this.currentObservation = undefined;
        this.trace.push('派发结果未知。先重新观察或查询记录，禁止重发。');
      } else if (unknown) await this.finish('uncertain', '动作已发出，结果待核对。' + message);
      else if (code === 'origin_changed' || code === 'permission') await this.finish('paused', message);
      else if (code === 'stale_document' && !this.revoked) {
        await this.refreshPage();
        this.trace.push('同源新文档已重新绑定，请用最新网页观察继续。');
      }
    } finally {
      this.inflightWrite = false;
    }
  }
  private async rejectRepeat(call: Call, reason: string) {
    await db.markAction(this.record.id, call.id, 'rejected', { summary: reason, targetRef: call.operation?.ref });
    this.feedback(call, { error: reason, retryBlocked: true, dispatched: false });
    this.trace.push(reason);
  }
  private async finishAtLimit() {
    if (this.rounds >= MAX_ROUNDS && !this.revoked && !this.pending)
      await this.finish('paused', `已达到 ${MAX_ROUNDS} 次模型调用上限`);
  }
  private async receivePiEvent() {
    this.check();
    if (!this.started) {
      await this.outcomes.load();
      if (this.browser.attached) await this.refreshPage();
    }
    this.browser.rememberUrls(this.text);
    const available = await this.browser.tools();
    this.check();
    const page = this.pageScope();
    const keyFor = (name: string, args: Record<string, unknown>) =>
      eventKey(browserToolNames.has(name) ? page : '', name, args);
    const tools = [
      ...historyTools, planTool, ...available, ...(this.page ? [listTool, observationTool] : []),
      ...(this.outcomes.canAssess ? [assessmentTool] : []), partialResultTool,
    ].filter(tool => Object.keys(tool.parameters.properties).length > 0 || !this.repetition.blocked(keyFor(tool.name, {})));
    const active = tools.map(t => t.name);
    const options = this.started ? undefined : {
      instructions, tools: [...historyTools, planTool, ...browserTools, listTool, observationTool, assessmentTool, partialResultTool],
      active, review: !!this.preferences.reviewAnswers,
    };
    this.started = true;
    this.note({ type: 'progress', detail: '正在判断下一步', round: this.rounds + 1 });
    type Next = { type: 'tool'; round: number; id: string; name: string; args: Record<string, unknown>; revision: number }
      | { type: 'answer'; text: string; round: number } | { type: 'paused'; detail: string };
    const runId = this.record.id;
    const next = this.native.request<Next>('pi.next', { runId, options, active, receipt: this.receipt });
    this.receipt = undefined;
    const [choice] = await Promise.all([
      next,
      ...this.additions.splice(0).map(text => this.native.request('pi.steer', { runId, text })),
    ]);
    if (this.revoked) return;
    if (choice.type === 'tool') this.check();
    if (choice.type === 'paused') return this.finish('paused', choice.detail);
    this.rounds = choice.round;
    if (choice.type === 'answer') {
      const answer = choice.text;
      this.accepting = false;
      const cited = [...this.rows.values()]
        .filter((row) => answer.includes(row.url))
        .sort((a, b) => answer.indexOf(a.url) - answer.indexOf(b.url));
      // A user-visible answer and a tool's delivery verdict are independent.
      await db.finishWithReply(this.record.id, answer,
        this.outcomes.unseen
          ? { status: 'uncertain', detail: '操作后未取得网页观察，结果待核对。' }
          : { status: 'completed' },
        this.lastList || (cited.length ? cited : undefined));
      this.revoked = true;
      await this.browser.release(true);
      this.note({ type: 'refresh' });
      return;
    }
    const { args, id, name, revision } = choice;
    const valid = !!args && typeof args === 'object' && !Array.isArray(args);
    const call: Call = { id, name, args, revision, eventKey: keyFor(name, args) };
    if (revision !== this.revision) {
      this.feedback(call, { error: '用户已追加说明，旧操作未执行。' });
      return;
    }
    const blocked = this.repetition.blocked(call.eventKey);
    if (!valid || (!blocked && !tools.some((tool) => tool.name === call.name))) {
      this.trace.push(`第 ${this.rounds} 轮失败：${call.name} · 未知工具或参数无效`);
      this.feedback(call, { error: '未知工具或参数无效' });
      return;
    }
    if (call.name === partialResultTool.name) {
      const answer = call.args.answer;
      if (typeof answer !== 'string' || !answer.trim()) {
        this.feedback(call, { error: '请写明进展和阻塞原因' });
        return;
      }
      await this.finish('paused', '执行已暂停', answer.trim());
      return;
    }
    const { fresh, action } = await db.reserveAction(this.record.id, call.id, call.name, call.args, this.rounds);
    this.check();
    if (!fresh) {
      if (action.status === 'unknown' || action.status === 'dispatched') {
        await this.finish('uncertain', '已有同编号动作，结果待核对。');
        return;
      }
      this.feedback(call, { status: action.status, result: action.result });
      return;
    }
    if (blocked) {
      await this.rejectRepeat(call, blocked);
      return;
    }
    this.note({ type: 'progress', detail: '正在调用 ' + call.name, round: this.rounds });
    if (browserToolNames.has(call.name)) {
      let preparation;
      let permission;
      try {
        preparation = await this.browser.prepare(call.name, call.args);
        call.clickTarget = preparation.clickTarget;
        permission = await authorization(this.record.id, call.args, preparation, !!this.preferences.reviewActions);
      } catch (error) {
        await db.markAction(this.record.id, call.id, 'failed', this.failureResult(call, error));
        this.reportFailure(call, errorText(error), codeOf(error));
        this.trackFailure(call.name, codeOf(error));
        if (codeOf(error) === 'origin_changed' || codeOf(error) === 'permission')
          await this.finish('paused', errorText(error));
        else if (codeOf(error) === 'stale_document') {
          await this.refreshPage();
          this.trace.push('同源新文档已重新绑定，请用最新网页观察继续。');
        }
        return;
      }
      this.check();
      if (isWriteTool(call.name) && !preparation.submissionKeyMaterial) {
        const operation = this.repetition.operation(page, call.name, call.args, this.currentObservation, preparation.clickTarget);
        call.operation = operation;
        const failureBlock = this.repetition.blocked(operation.key);
        if (failureBlock) {
          await this.rejectRepeat(call, failureBlock);
          return;
        }
        if (this.repetition.pending(operation.key)) {
          await this.refreshPage();
          this.check();
          const refreshed = this.repetition.operation(this.pageScope(), call.name, call.args, this.currentObservation, preparation.clickTarget);
          const reason = refreshed.key === operation.key && this.repetition.progressBlock(operation.key);
          if (reason) {
            await this.rejectRepeat(call, reason);
            return;
          }
          if (!this.repetition.pending(operation.key) || refreshed.key !== operation.key) {
            const summary = '已观察到先前操作后的变化，请先核对最新网页。此次未再次派发。';
            await db.markAction(this.record.id, call.id, 'rejected', { summary });
            this.feedback(call, { summary });
            return;
          }
        }
      }
      if (permission) {
        const { preview, submissionKey, repeat, review } = permission;
        if (!review) {
          await this.dispatch(call, preview, submissionKey);
          return;
        }
        this.check();
        if (await this.superseded(call)) return;
        this.pending = { call, preview, submissionKey, repeat };
        await db.updateRun(
          this.record.id,
          { status: 'awaiting_confirmation', detail: '等待用户确认操作' },
          'running',
        );
        this.check();
        const warning = repeat ? '此前已派发过相同操作。确认后将再次执行，请先核对是否需要重复。\n' : '';
        this.note({ type: 'confirmation', callId: call.id, preview: warning + preview });
        return;
      }
    }
    await this.dispatch(call);
  }
  // Chrome only relays Pi's tool requests. The panel waits for confirmation
  // or the terminal event and does not schedule model requests.
  async drive() {
    if (this.busy) throw new Error('本轮仍在运行');
    while (!this.revoked && !this.pending) await this.step();
    return this.state();
  }
  async step() {
    if (this.busy || this.pending || this.revoked) return this.state();
    this.busy = true;
    try {
      await this.receivePiEvent();
      await this.finishAtLimit();
    } catch (error) {
      await this.finish('failed', errorText(error));
    } finally {
      this.busy = false;
    }
    return this.state();
  }
  async confirm(callId: string, approved: boolean) {
    const pending = this.pending;
    if (!pending || pending.call.id !== callId || this.revoked || this.busy)
      throw new Error('确认已失效');
    this.pending = undefined;
    this.accepting = false;
    this.busy = true;
    try {
      this.check();
      if (!approved) {
        await db.markAction(this.record.id, callId, 'rejected');
        await this.finish('stopped', '用户拒绝了操作。');
      } else {
        await db.updateRun(this.record.id, { status: 'running', detail: '' }, 'awaiting_confirmation');
        await this.dispatch(pending.call, pending.preview, pending.submissionKey, pending.repeat);
        this.accepting = true;
        await this.finishAtLimit();
      }
    } catch (error) {
      await this.finish('failed', errorText(error));
    } finally {
      this.busy = false;
    }
    return this.state();
  }
  state() {
    return { done: this.revoked, awaiting: !!this.pending };
  }
}
