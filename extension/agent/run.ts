import { historyStore as db } from '../history';
import { eventKey, RepetitionDetector, type Operation, type Progress } from './repetition';
import type { Task, TaskStatus } from '../history/types';
import {
  type PageObservation,
  type ClickTarget,
  type ClickReceipt,
  bindTab,
  browserTools,
  executeAction,
  isWriteTool,
  observe,
  pageRevision,
  prepareAction,
  playwrightReady,
  releaseBrowser,
} from '../browser';
import { watchOpenedTab } from '../browser/opened-tab';
import { observeAfterWrite } from '../browser/write-observation';
import { NativeClient } from '../native';
import {
  checkedList,
  decision,
  historyTools,
  instructions,
  listTool,
  partialResultTool,
  verificationTool,
  type ModelTurn,
  type WireItem,
} from './protocol';

export type Binding = Awaited<ReturnType<typeof bindTab>>;
type Call = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  eventKey: string;
  operation?: Operation;
  clickTarget?: ClickTarget;
  output: WireItem[];
};
type Pending = { call: Call; preview: string; submissionKey?: string };
type Note = (event: Record<string, unknown>) => void;
const MAX_ROUNDS = 50;
const browserToolNames = new Set(browserTools.map((tool) => tool.name));

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function codeOf(error: unknown) {
  return (error as { code?: string })?.code;
}
function requestsSubmissionReview(goal: string) {
  if (/(?:无需|不用|不必|不要|免于).{0,5}确认|without (?:my )?(?:approval|confirmation)/i.test(goal)) return false;
  return /(?:提交|报名|发送|保存|下单|购买|删除|支付)前.{0,16}(?:确认|同意|批准|核对|审核)|(?:等我|经我|让我|我先|先给我).{0,12}(?:确认|同意|批准|核对|过目)|(?:确认|批准|同意)(?:后|以后|了)(?:再|才).{0,8}(?:提交|报名|发送|保存|下单|购买|删除|支付)|(?:ask|check with me|confirm|approval).{0,35}before (?:you )?(?:submi|send|sav|delet|purchas)|(?:after|until).{0,12}(?:approve|confirm|approval|confirmation)/i.test(goal);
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
  return compact(preview, limit);
}

// Keeps only the most recent protocol exchange in memory. The durable transcript,
// decisions, ordered results and incremental summaries reconstruct earlier context.
export class AgentRun {
  private rounds = 0;
  private readonly deadline = Date.now() + 300_000;
  private replay: WireItem[] = [];
  private evidence = '';
  private page = '';
  private rows = new Map<string, { label: string; value: string; url: string }>();
  private knownUrls = new Set<string>();
  private finalChecks = 0;
  private proposeConfirmation = false;
  private confirmationRepairs = 0;
  private offline = new Set<string>();
  private retryEffect?: 'read' | 'write';
  private writes = 0;
  private submissionSent = false;
  private beforeSubmission = new Set<string>();
  private receiptLines() {
    return (this.currentObservation?.text || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !this.beforeSubmission.has(line))
      .slice(0, 60);
  }
  private lookupSources = false;
  private currentObservation?: PageObservation;
  private controller = new AbortController();
  private history = '';
  private trace: string[] = [];
  private lastFailure?: string;
  private repetition = new RepetitionDetector();
  private matchedLines = new Set<string>();
  private pending?: Pending;
  private busy = false;
  private revoked = false;
  private inflightWrite = false;
  private lastList?: ReturnType<typeof checkedList>;
  private rpc = (method: string, params: Record<string, unknown>) =>
    this.native.request<any>(method, params);

  constructor(
    readonly task: Task,
    private binding: Binding | undefined,
    private native: NativeClient,
    private note: Note,
  ) {}
  get done() {
    return this.revoked;
  }
  get target() {
    return this.binding;
  }
  private check() {
    if (this.revoked) throw new Error('任务已停止');
    if (Date.now() >= this.deadline) throw new Error('已达到 5 分钟任务时限');
  }
  private async finish(status: TaskStatus, detail: string, partialReply?: string) {
    if (this.submissionSent && ['paused', 'failed', 'stopped'].includes(status)) {
      status = 'uncertain';
      detail = '提交已发出，结果待核对。' + detail;
    }
    if (this.revoked) return;
    this.revoked = true;
    this.controller.abort();
    this.pending = undefined;
    try {
      if (partialReply && (status === 'paused' || status === 'uncertain')) {
        await db.finishWithReply(this.task.id, partialReply, { status, detail }, this.lastList);
      } else {
        await db.updateTask(this.task.id, { status, detail });
      }
    } finally {
      if (this.binding) {
        const keepBridge = !this.inflightWrite && (status === 'failed' || (status === 'paused' && !!partialReply));
        await releaseBrowser(this.binding, this.rpc, keepBridge).catch(() => {});
      }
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
            ? '任务已暂停，继续前请核对当前页面。'
            : '用户已停止任务。'),
    );
  }
  private pageScope(observation = this.currentObservation) {
    return JSON.stringify([this.binding?.tabId, this.binding?.documentId, observation?.pageVisit, observation?.url]);
  }
  private rememberObservation(observation: PageObservation) {
    for (const evidence of this.repetition.observe(this.pageScope(observation), observation))
      this.trace.push('后续观察已核实先前操作的进展：' + evidence);
    this.currentObservation = observation;
    this.page = pageForPrompt(observation, this.task.goal);
    this.evidence = (this.evidence + '\n' + this.page).slice(-80000);
    for (const item of observation.rows || []) this.rows.set(item.url, item);
    for (const control of observation.controls || []) if (control.href) this.knownUrls.add(control.href);
  }
  private async readBoundPage(binding: Binding) {
    try {
      return await observe(binding);
    } catch (error) {
      if (codeOf(error) !== 'stale_document') throw error;
      this.check();
      await releaseBrowser(binding, this.rpc).catch(() => {});
      this.binding = await bindTab(binding.tabId, binding.origin);
      return observe(this.binding);
    }
  }
  private async refreshPage() {
    if (this.binding) this.rememberObservation(await this.readBoundPage(this.binding));
  }
  private trackFailure(name: string, code?: string) {
    if (code !== 'executor_unavailable' && code !== 'unavailable') return;
    this.offline.add(name.split('_')[0]!);
    this.retryEffect = isWriteTool(name) ? 'write' : 'read';
    this.trace.push('上一执行器不可用，该操作没有派发。请在可用工具中选择另一种方式完成它。');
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
    // A repeated error already has its own entry among the active retry limits.
    this.lastFailure = reason ? undefined : failure;
    if (reason) {
      this.trace.push(reason + '。请选择其他操作；没有可行路径时使用 report_partial_result 说明阻塞。');
    }
    this.feedback(call, {
      error: message, code, target, failureCount: count, retryBlocked: !!reason,
    });
  }
  private feedback(call: Call, result: unknown, image?: string) {
    this.replay = [
      ...call.output.filter((item) => item.type === 'function_call' || item.type === 'reasoning'),
      { type: 'function_call_output', call_id: call.id, output: compact(result, 16000) },
    ];
    if (image)
      this.replay.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: image, detail: 'high' }],
      });
  }
  private async dispatch(call: Call, approval?: string, submissionKey?: string) {
    this.check();
    const { id, name, args } = call;
    if (!(await db.beginDispatched(this.task.id, id, submissionKey))) {
      this.check();
      await db.markAction(this.task.id, id, 'rejected');
      this.reportFailure(call, '不可重复派发，请读取网页或历史核对先前结果。');
      return;
    }
    let image: string | undefined;
    let data: unknown;
    let summary = name;
    let attempted = false;
    let progress: Progress | undefined;
    let receipt: ClickReceipt | undefined;
    const click = call.clickTarget;
    const target = () => click && ({ ref: click.ref, role: click.role, label: click.label, ...receipt });
    let opened: ReturnType<typeof watchOpenedTab> | undefined;
    try {
      this.check();
      if (name === 'finish_submission' && this.submissionSent) {
        const { state, evidence, answer } = args;
        if (
          !['confirmed', 'continue', 'unknown'].includes(String(state)) ||
          typeof answer !== 'string' ||
          !answer.trim()
        )
          throw new Error('请提供核对结论');
        const lines = this.receiptLines();
        const quote = String(evidence ?? '').trim();
        const evidenceId = /^E(\d+)$/i.exec(quote);
        const line = evidenceId
          ? lines[Number(evidenceId[1]) - 1]
          : lines.find((text) => quote.length > 1 && text.includes(quote));
        if (
          state !== 'unknown' &&
          (!line ||
            /未收到|未查到|失败|未提交|正在提交|待核对|查询.*回执$|not found|failed|pending/i.test(line))
        ) {
          throw new Error(
            '需要选择当前网页新增的回执证据。可选编号及网页原文 ' +
              compact(
                lines.map((text, i) => ['E' + (i + 1), text]),
                1700,
              ),
          );
        }
        if (state === 'continue') {
          this.submissionSent = false;
          await db.appendMessage(this.task.conversationId, {
            role: 'tool',
            taskId: this.task.id,
            callId: id,
            text: '已核实的提交回执',
            data: { receiptEvidence: line },
          });
          this.repetition.succeeded(call.eventKey);
          this.feedback(call, { verified: line });
          this.trace.push('提交结果已核对 ' + line);
          await db.markAction(this.task.id, id, 'succeeded', { summary: '提交回执已核对，继续任务' });
          return;
        }
        await db.markAction(this.task.id, id, 'succeeded', { summary: '提交核对：' + String(state) });
        if (state === 'unknown') await this.finish('uncertain', answer);
        else {
          await db.completeWithAnswer(
            this.task.id,
            answer.includes(line!) ? answer : answer + '\n网页回执：' + line,
            { receiptEvidence: line },
          );
          this.revoked = true;
          if (this.binding) await releaseBrowser(this.binding, this.rpc, true).catch(() => {});
          this.note({ type: 'refresh' });
        }
        return;
      }
      if (name === 'search_history') {
        if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('缺少搜索词');
        const matches = await db.searchHistory(this.task.conversationId, args.query, 8);
        data = { matches, note: '以下为匹配摘录。引用原话前通过 read_history 回读命中的消息。' };
        this.lookupSources =
          matches.length > 0 &&
          /原话|原文|逐字|当时.{0,5}(?:理由|原因)|verbatim|original wording|exact quote/i.test(
            this.task.goal,
          );
      } else if (name === 'read_history') {
        if (!Array.isArray(args.message_ids) || !args.message_ids.every((id) => typeof id === 'string'))
          throw new Error('无效的消息编号');
        const messages = await db.readHistory(this.task.conversationId, args.message_ids, 1);
        for (const msg of messages) this.rememberUrls(msg.text + ' ' + JSON.stringify(msg.data));
        data = messages;
        if (messages.length) this.lookupSources = false;
      } else if (name === 'record_result_list') {
        this.lastList = checkedList(args.items, this.evidence);
        data = this.lastList;
        await db.appendMessage(this.task.conversationId, {
          role: 'tool',
          taskId: this.task.id,
          callId: id,
          text: '已核实的有序结果',
          data,
        });
      } else {
        if (!this.binding) throw new Error('需要先授权目标页');
        if (name === 'dom_navigate' && !this.knownUrls.has(String(args.url)))
          throw new Error('请先从已观察页面、用户指令或对话原文核对目标链接');
        this.inflightWrite = isWriteTool(name);
        attempted = true;
        if (submissionKey)
          this.beforeSubmission = new Set(
            (this.currentObservation?.text || '').split('\n').map((line) => line.trim()),
          );
        if (['dom_click', 'pw_click', 'cdp_click', 'cdp_key'].includes(name))
          opened = watchOpenedTab(this.binding.tabId, this.binding.origin, this.controller.signal);
        const result = await executeAction(
          this.binding,
          name,
          args,
          this.rpc,
          approval,
          this.controller.signal,
          click?.ref,
        );
        ({ summary, image, data, receipt } = result);
        if (submissionKey) {
          this.submissionSent = true;
          summary = '提交已派发一次。现在只核对结果；如有查询回执的链接请跟随。';
        }
        if (this.retryEffect === 'read' || (this.retryEffect === 'write' && isWriteTool(name)))
          this.retryEffect = undefined;
        if (name === 'dom_observe' || name === 'cdp_find_clickables') {
          const observation = data as PageObservation;
          this.rememberObservation(observation);
          const { count, warning } = this.repetition.unchangedRead(this.rounds, eventKey(this.pageScope(), name, args), observation);
          if (warning) summary += `；近 20 轮已读到相同结果 ${count} 次，请核查操作目标或换一种方式`;
        }
        if (isWriteTool(name) && !this.revoked) {
          this.writes++;
          let followed = false;
          const follow = async (graceMs = 0) => {
            const id = await opened?.take(graceMs);
            if (id === undefined) return;
            this.check();
            const parent = this.binding!;
            await db.updateTask(this.task.id, { tabId: id }, 'running');
            this.check();
            const child = await bindTab(id, parent.origin);
            this.check();
            this.binding = child;
            this.task.tabId = id;
            followed = true;
            await releaseBrowser(parent, this.rpc).catch(() => {});
            this.note({ type: 'target' });
          };
          const expected = this.repetition.expectations(call.operation, (args.waitForText as string[] | undefined) ?? []);
          const afterWrite = async () => {
            // Chrome can report a popup just after the click returns. Keep listening
            // throughout a text wait as the site may open its detail page asynchronously.
            await follow(250);
            return observeAfterWrite(
              this.currentObservation,
              expected,
              async () => { await follow(); return this.readBoundPage(this.binding!); },
              async () => { await follow(); return pageRevision(this.binding!); },
              this.controller.signal,
            );
          };
          const { observation, status, evidence } = await afterWrite().catch((error) => {
            throw Object.assign(new Error('操作已发出，但读取操作后的页面失败：' + errorText(error)), {
              code: 'unknown_result',
            });
          });
          if (!submissionKey && call.operation && this.currentObservation) {
            const samePage = call.operation.page === this.pageScope(observation);
            progress = samePage
              ? this.repetition.afterWrite(call.operation, this.currentObservation, observation, status, expected, this.rounds)
              : { outcome: 'navigated' };
          }
          this.rememberObservation(observation);
          if (status === 'matched') {
            for (const line of evidence) this.matchedLines.add(line);
            this.trace.push('网页出现预期文字 ' + evidence.join(' ').slice(0, 400));
          }
          const control = name === 'dom_fill' || name === 'dom_select'
            ? observation.controls.find((control) => control.ref === args.ref)
            : undefined;
          data = {
            action: data,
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
      await db.markAction(this.task.id, id, 'succeeded', {
        summary, ...(click && { target: target() }), ...(progress && { progress, targetRef: call.operation?.ref }),
      });
      this.repetition.succeeded(call.eventKey);
      if (call.operation) this.repetition.succeeded(call.operation.key);
      this.feedback(call, { summary, target: click && { ...target(), rowHint: click.rowHint }, data, progress }, image);
      this.trace.push(name + '：' + summary.slice(0, 250));
    } catch (error) {
      const code = codeOf(error);
      const message = errorText(error);
      if (name === 'dom_fill' && (code === 'edit_blocked' || code === 'edit_unverified' || code === 'unknown_result')) {
        const reason = code === 'edit_blocked' ? '填写已暂停' : '填写结果待核对';
        const detail = reason + '。' + message + '。本次填写未执行发送或提交。';
        await db.markAction(this.task.id, id, code === 'edit_blocked' ? 'failed' : 'unknown', { summary: detail });
        await this.finish('paused', detail);
        return;
      }
      const unknown =
        attempted &&
        isWriteTool(name) &&
        (code === 'unknown_result' || code === 'origin_changed' || code === 'stale_document');
      await db.markAction(this.task.id, id, unknown ? 'unknown' : 'failed', {
        summary: message, ...(click && { target: target() }),
      });
      this.reportFailure(call, message, code);
      if (!unknown) this.trackFailure(name, code);
      if (unknown) await this.finish('uncertain', '动作已发出，结果待核对。' + message);
      else if (code === 'origin_changed' || code === 'permission') await this.finish('paused', message);
      else if (code === 'stale_document' && !this.revoked) {
        await this.refreshPage();
        this.trace.push('同源新文档已重新绑定，请用最新网页观察继续。');
      }
    } finally {
      opened?.close();
      this.inflightWrite = false;
    }
  }
  private rememberUrls(text: string) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'\\()，。；]+/g)) {
      try {
        this.knownUrls.add(new URL(match[0]).href);
      } catch {
        /* prose may contain an incomplete link */
      }
    }
  }
  private async rejectRepeat(call: Call, reason: string) {
    await db.markAction(this.task.id, call.id, 'rejected', { summary: reason, targetRef: call.operation?.ref });
    await this.finishWithProgress(reason);
  }
  private async finishAtLimit() {
    if (this.rounds >= MAX_ROUNDS && !this.revoked && !this.pending)
      await this.finishWithProgress(`已达到 ${MAX_ROUNDS} 轮任务上限`);
  }
  private async finishWithProgress(stopReason?: string, answer?: string) {
    const actions = await db.listActions(this.task.id);
    const blocks = this.repetition.activeBlockReasons;
    const detail = stopReason ?? blocks.at(-1) ?? '任务已暂停';
    const report = [detail + '。'];
    const additional = blocks.filter(reason => reason !== detail);
    if (additional.length) report.push('另有操作达到重试上限\n' + additional.join('\n'));
    const counts = new Map<string, number>();
    const updates: string[] = [];
    for (const action of actions) {
      if (action.status !== 'succeeded') continue;
      counts.set(action.tool, (counts.get(action.tool) ?? 0) + 1);
      const result = action.result as { summary?: string; progress?: Progress } | undefined;
      if (isWriteTool(action.tool) && result?.summary && !result.progress?.blocked) updates.push(result.summary);
    }
    if (answer) report.push(answer);
    if (counts.size && !answer) {
      report.push('已执行 ' + [...counts].map(([name, n]) => `${name} × ${n}`).join('、') + '。');
    }
    if (this.lastList?.length) {
      report.push('已核实的结果\n' + this.lastList.map((row) =>
        [row.label, row.value, row.url].filter(Boolean).join(' · '),
      ).join('\n'));
    }
    if (this.matchedLines.size) {
      report.push('网页出现过的匹配文字\n' + [...this.matchedLines].slice(-8).join('\n'));
    }
    const receipt = this.trace.findLast((line) => line.startsWith('提交结果已核对 '));
    if (receipt) report.push(receipt);
    if (updates.length && !answer) report.push('最近网页操作\n' + [...new Set(updates.slice(-3))].join('\n'));
    if (this.lastFailure) report.push('最近一次失败\n' + this.lastFailure);
    report.push(this.submissionSent ? '提交已发出，回执仍待核实。' : '任务仍待完成，可以在本对话继续。');
    await this.finish(this.submissionSent ? 'uncertain' : 'paused', detail, report.join('\n\n'));
  }
  private async iteration() {
    this.check();
    this.rounds++;
    if (this.rounds === 1) {
      const previous = (await db.listTasks(this.task.conversationId))
        .filter((t) => t.id !== this.task.id && (t.status === 'uncertain' || t.status === 'paused'))
        .slice(0, 3);
      const context = await db.buildContext(this.task.conversationId, {
        budgetTokens: 6000,
        summarize: async ({ messages }) => {
          const response = await this.native.request<{
            entries: { text: string; sourceIds: string[] }[];
          }>('model.summarize',
            { messages: messages.map(({ id, role, text }) => ({ id, role, text })) },
            undefined,
            this.controller.signal,
          );
          return response.entries;
        },
      });
      this.check();
      this.history =
        context.text +
        '\n近期中断任务（继续前核对） ' +
        compact(previous.map((t) => ({ goal: t.goal, status: t.status, detail: t.detail })));
      this.rememberUrls(this.history);
      this.rememberUrls(this.task.goal);
      await this.refreshPage();
    }
    this.check();
    const bridgeReady = this.binding && !this.offline.has('pw') && await playwrightReady(this.binding, this.rpc);
    this.check();
    const available = browserTools.filter((tool) =>
      !(bridgeReady && tool.name === 'cdp_find_clickables') &&
      !this.offline.has(tool.name.split('_')[0]!) && (bridgeReady || !tool.name.startsWith('pw_')),
    );
    const confirming = this.proposeConfirmation;
    const verify = this.submissionSent;
    let tools = this.lookupSources
      ? historyTools.filter((t) => t.name === 'read_history')
      : verify
        ? [
            ...available.filter(
              (t) =>
                !isWriteTool(t.name) ||
                ['dom_scroll', 'dom_click', 'dom_navigate', 'pw_click'].includes(t.name),
            ),
            verificationTool,
          ]
        : confirming
          ? available.filter((tool) =>
              ['dom_click', 'pw_click', 'cdp_click', 'cdp_key'].includes(tool.name),
            )
          : this.retryEffect
            ? available
            : this.binding
              ? [...available, ...historyTools, listTool]
              : historyTools;
    const page = this.pageScope();
    const keyFor = (name: string, args: Record<string, unknown>) =>
      eventKey(browserToolNames.has(name) ? page : '', name, args);
    tools = tools.filter((tool) =>
      Object.keys(tool.parameters.properties).length > 0 || !this.repetition.blocked(keyFor(tool.name, {})),
    );
    if (this.repetition.hasBlock || this.rounds === MAX_ROUNDS) tools = [...tools, partialResultTool];
    if (!tools.length) throw new Error('可用执行器均未能完成本次操作');
    this.note({ type: 'progress', detail: '正在判断下一步', round: this.rounds });
    const input = [
      {
        role: 'user',
        content:
          '本地对话记录\n' +
          this.history +
          '\n当前任务的动作摘要\n' +
          this.trace.join('\n') +
          '\n最近一次网页观察\n' +
          (this.page || '尚未授权网页') +
          '\n用户当前目标\n' +
          this.task.goal +
          (this.rounds >= MAX_ROUNDS - 2
            ? `\n本轮计入 ${MAX_ROUNDS} 轮预算，之后还可用 ${MAX_ROUNDS - this.rounds} 轮。任务已完成可直接答复；最后一轮仍缺证据时，调用 report_partial_result 交代进展。`
            : '') +
          (verify
            ? '\n提交已经发出。只核查本轮结果：如果当前显示回执号，以 finish_submission 结束；如果响应丢失，使用 dom_navigate 打开观察中已经给出的查询回执链接。核查回执不需要再次确认。如果最终无法查实，以 unknown 结束。以下是当前网页新增证据的编号，可将编号原样作为 evidence 参数。\n' +
              compact(
                this.receiptLines().map((line, i) => ['E' + (i + 1), line]),
                2500,
              )
            : ''),
      },
      ...this.replay,
    ];
    const started = Date.now();
    let turn: ModelTurn;
    try {
      turn = await this.native.request<ModelTurn>(
        'model.turn',
        {
          instructions,
          input,
          tools,
          requireTool: this.lookupSources || verify || confirming || !!this.retryEffect,
        },
        undefined,
        this.controller.signal,
      );
    } catch (error) {
      await db.recordModelCall(this.task.id, {
        elapsedMs: Date.now() - started,
        error: errorText(error),
      });
      throw error;
    }
    const callId = turn.output.find((item) => item.type === 'function_call')?.call_id;
    await db.recordModelCall(this.task.id, {
      model: turn.model,
      responseId: turn.responseId,
      callId: typeof callId === 'string' ? callId : undefined,
      elapsedMs: Date.now() - started,
      inputTokens: turn.usage?.input_tokens,
      outputTokens: turn.usage?.output_tokens,
    });
    this.check();
    const choice = decision(turn.output);
    if (choice.kind === 'answer') {
      if (verify) {
        await this.finish('uncertain', '提交已发出，结果待核对。');
        return;
      }
      if (this.retryEffect) {
        await this.finish('failed', choice.text);
        return;
      }
      if (
        this.binding &&
        this.writes &&
        this.confirmationRepairs < 2 &&
        requestsSubmissionReview(this.task.goal) &&
        /(?:确认.{0,55}(?:提交|报名|发送)|(?:提交|报名|发送).{0,50}(?:确认|是否|可以吗)|confirm.{0,70}(?:submit|send)|(?:submit|send).{0,50}confirm)/is.test(
          choice.text,
        ) &&
        !/(?:不要|禁止|暂不|先不|别|无需)(?:.{0,2})(?:提交|报名|发送)|draft only|do not submit/i.test(
          this.task.goal,
        ) &&
        !/(?:已(?:经)?提交|回执号.{0,3}[A-Z0-9]|已报名成功)/i.test(choice.text)
      ) {
        this.confirmationRepairs++;
        this.proposeConfirmation = true;
        this.trace.push(
          '你已请求用户确认。现在选择对应提交控件，系统只生成确认卡；用户点击批准前不会执行。',
        );
        this.replay = [];
        return;
      }
      if (this.binding && this.writes && this.finalChecks < 2) {
        const previous = this.page;
        await this.refreshPage();
        this.check();
        if (this.page !== previous) {
          this.finalChecks++;
          this.trace.push('页面在准备答复时已更新。请使用最新观察核对并完成任务。');
          this.replay = [];
          return;
        }
      }
      const cited = [...this.rows.values()]
        .filter((row) => choice.text.includes(row.url))
        .sort((a, b) => choice.text.indexOf(a.url) - choice.text.indexOf(b.url));
      await db.completeWithAnswer(
        this.task.id,
        choice.text,
        this.lastList || (cited.length ? cited : undefined),
      );
      this.revoked = true;
      if (this.binding) await releaseBrowser(this.binding, this.rpc, true).catch(() => {});
      this.note({ type: 'refresh' });
      return;
    }
    const args = choice.args;
    const valid = !!args && typeof args === 'object' && !Array.isArray(args);
    const callArgs = valid ? args as Record<string, unknown> : {};
    const call: Call = {
      id: choice.id,
      name: choice.name,
      args: callArgs,
      eventKey: keyFor(choice.name, callArgs),
      output: turn.output,
    };
    const blocked = this.repetition.blocked(call.eventKey);
    if (!valid || (!blocked && !tools.some((tool) => tool.name === call.name))) {
      this.lastFailure = `第 ${this.rounds} 轮失败：${call.name} · 未知工具或参数无效`;
      this.trace.push(this.lastFailure);
      this.feedback(call, { error: '未知工具或参数无效' });
      return;
    }
    if (call.name === partialResultTool.name) {
      const answer = call.args.answer;
      const detail = this.rounds === MAX_ROUNDS ? `已达到 ${MAX_ROUNDS} 轮任务上限` : undefined;
      await this.finishWithProgress(detail, typeof answer === 'string' ? answer.trim() : undefined);
      return;
    }
    const { fresh, action } = await db.reserveAction(this.task.id, call.id, call.name, call.args);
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
    if (this.binding && browserToolNames.has(call.name)) {
      let preparation;
      try {
        preparation = await prepareAction(this.binding, call.name, call.args);
        call.clickTarget = preparation.clickTarget;
      } catch (error) {
        await db.markAction(this.task.id, call.id, 'failed', { summary: errorText(error) });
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
            await db.markAction(this.task.id, call.id, 'rejected', { summary });
            this.feedback(call, { summary });
            return;
          }
        }
      }
      if (
        verify &&
        (preparation.confirmation ||
          (['dom_click', 'pw_click'].includes(call.name) &&
            !this.currentObservation?.controls.some((c) => c.ref === call.args.ref && c.role === 'link')))
      ) {
        await db.markAction(this.task.id, call.id, 'rejected');
        this.reportFailure(call, '提交已经发出。请仅查看页面或打开回执查询链接。');
        return;
      }
      if (confirming && !preparation.submissionKeyMaterial) {
        await db.markAction(this.task.id, call.id, 'rejected');
        this.reportFailure(call, '所选控件不会生成确认卡，请选择请求授权的提交控件');
        return;
      }
      if (preparation.confirmation) {
        this.proposeConfirmation = false;
        const submissionKey = preparation.submissionKeyMaterial
          ? await fingerprint(preparation.submissionKeyMaterial)
          : undefined;
        const requestedReview = call.args.confirmBeforeAction === true
          || (submissionKey && requestsSubmissionReview(this.task.goal));
        if (!requestedReview) {
          await this.dispatch(call, preparation.confirmation, submissionKey);
          return;
        }
        this.pending = { call, preview: preparation.confirmation, submissionKey };
        await db.updateTask(
          this.task.id,
          { status: 'awaiting_confirmation', detail: '等待用户确认操作' },
          'running',
        );
        this.note({ type: 'confirmation', callId: call.id, preview: preparation.confirmation });
        return;
      }
    }
    await this.dispatch(call);
  }
  async step() {
    if (this.busy || this.pending || this.revoked) return this.state();
    this.busy = true;
    try {
      await this.iteration();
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
    this.busy = true;
    try {
      this.check();
      if (!approved) {
        await db.markAction(this.task.id, callId, 'rejected');
        await this.finish('stopped', '用户拒绝了操作。');
      } else {
        await db.updateTask(this.task.id, { status: 'running', detail: '' }, 'awaiting_confirmation');
        await this.dispatch(pending.call, pending.preview, pending.submissionKey);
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

async function fingerprint(args: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(args)));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}
