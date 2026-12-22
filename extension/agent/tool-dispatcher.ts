import { validFiles, type Attachment } from '../browser/upload';
import { hidden } from '../../host/src/shared/mask';
import { scanList } from './list-scan';
import { historyStore as db, type Run, type RunStatus } from '../history';
import { browserTools, isBrowserTool, isWriteTool, type ClickReceipt, type ClickTarget } from '../browser';
import { BrowserSession, type Authorization } from './browser-session';
import { PageObservations, type PreparedCall, type RetryRejection, type ToolResult } from './page-observations';
import { eventKey, RepetitionDetector } from './repetition';
import { TurnRecovery } from './recovery';
import { Outcomes } from './outcomes';
import { executeSessionTool } from './session-tools';
import {
  historyTools, observationTool, planTool, listTool, partialResultTool, assessmentTool,
  type Note, type ToolRequest,
} from './protocol';

type Call = PreparedCall & { eventKey: string; attachments?: Attachment[] };
type Receipt = { id: string; text: string; image?: string; error: boolean; progress?: true };

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function clickDetails(click?: ClickTarget, receipt?: ClickReceipt) {
  return click && { ref: click.ref, role: click.role, label: click.label, ...receipt };
}

export const schemas = [...historyTools, planTool, ...browserTools, listTool, observationTool, assessmentTool, partialResultTool];

// Only the dispatcher advances the lifecycle of a reserved call. An approved
// call resumes at the same dispatch gate as a call that needed no review.
export class ToolDispatcher {
  private readonly repetition = new RepetitionDetector();
  private readonly recovery = new TurnRecovery();
  private readonly pages: PageObservations;
  private pending?: Call;
  private executing?: Call;
  private receipt?: Receipt;
  private scanDelivery?: { id: string; acknowledge: () => Promise<void> };
  private revision = 0;
  rounds = 0;
  readonly outcomes: Outcomes;

  constructor(
    private record: Run,
    private browser: BrowserSession,
    private note: Note,
    private check: () => void,
    private finish: (status: RunStatus, detail: string, partial?: { id: string; answer: string }) => Promise<void>,
    private signal: AbortSignal,
    private confirmation: (callId: string, waiting: boolean) => Promise<void>,
  ) {
    this.outcomes = new Outcomes(record);
    this.pages = new PageObservations(browser, this.repetition);
    browser.rememberUrls(record.input);
  }

  get awaiting() { return !!this.pending; }
  get incompleteScan() { return this.recovery.incomplete; }
  get inflightWrite() { return !!this.executing && isWriteTool(this.executing.name); }
  matches(callId: string) { return this.pending?.id === callId; }

  async acknowledgeScan(id?: string) {
    const batch = this.scanDelivery;
    if (!batch || batch.id !== id) return;
    this.scanDelivery = undefined;
    // Failed cleanup leaves the staged data in place. Resume checks the
    // original Pi receipt again before deciding whether to replay it.
    await batch.acknowledge().catch(() => {});
  }

  takeReceipt() {
    const receipt = this.receipt;
    this.receipt = undefined;
    const review = !this.outcomes.pending && this.recovery.review();
    if (receipt && review) return { ...receipt, review };
    return receipt;
  }

  steer(text: string) {
    this.revision++;
    this.recovery.reset();
    this.browser.interruptActivation();
    this.repetition.resetRoutes();
    this.browser.rememberUrls(text);
  }

  async initialize() {
    await this.outcomes.load();
    if (this.browser.attached) await this.pages.refresh();
  }

  private key(name: string, args: ToolRequest['args']) {
    return eventKey(isBrowserTool(name) ? this.pages.scope : '', name, args);
  }

  async active() {
    const available = new Set((await this.browser.tools()).map(tool => tool.name));
    return schemas.filter(({ name, parameters }) => {
      if (isBrowserTool(name) && !available.has(name)) return false;
      if (name === 'dom_fill_batch' && (this.pages.current?.controls.filter(c =>
        !c.disabled && !c.blocked && !c.richText && !c.multiple && c.value !== undefined && c.value !== hidden &&
        !['checkbox','radio','file','password','range','color'].includes(c.role)).length ?? 0) < 2) return false;
      if (!this.pages.current && (name === 'dom_scan' || name === 'dom_scroll' || Object.hasOwn(parameters.properties, 'ref')))
        return false;
      if (name === listTool.name && !this.pages.current) return false;
      if (name === observationTool.name && !this.pages.recorded) return false;
      if (name === assessmentTool.name && !this.outcomes.canAssess) return false;
      return parameters.required.length > 0 || !this.repetition.blocked(this.key(name, {}));
    }).map(tool => tool.name);
  }

  private feedback(call: Call, payload: Record<string, unknown>, image?: string, advanced = false) {
    const { id, notices } = call;
    const text = JSON.stringify({
      ...payload,
      ...(notices.length && { notices }),
      ...(this.outcomes.canAssess && { outcomes: this.outcomes.describe() }),
    });
    this.receipt = { id, text, image, error: !!payload.error };
    if (advanced && call.revision === this.revision) this.receipt.progress = true;
  }

  async handle(choice: ToolRequest, active: string[]) {
    const { args, id, name, revision, round } = choice;
    this.rounds = round;
    const valid = !!args && typeof args === 'object' && !Array.isArray(args);
    const call: Call = {
      type: 'tool', args, id, name, revision, round, notices: [], eventKey: this.key(name, valid ? args : {}),
    };
    if (revision !== this.revision)
      return this.feedback(call, { error: '用户已追加说明，旧操作未执行。' });
    if (choice.reviewed) this.recovery.acknowledgeReview();
    const blocked = this.repetition.blocked(call.eventKey);
    if (!valid || (!blocked && !active.includes(name))) {
      call.notices.push(`第 ${round} 轮失败：${name} · 未知工具或参数无效`);
      return this.feedback(call, { error: '未知工具或参数无效' });
    }
    if (name === partialResultTool.name) {
      const answer = args.answer;
      if (typeof answer !== 'string' || !answer.trim())
        return this.feedback(call, { error: '请写明进展和阻塞原因' });
      if (choice.budget?.phase !== 'closing' && !this.outcomes.pending) {
        const hint = this.recovery.reconsider(active);
        if (hint) return this.feedback(call, { error: hint, code: 'continuation_available' });
      }
      return this.finish('paused', '执行已暂停', { id, answer: answer.trim() });
    }

    const { fresh, action, replay } = await db.reserveAction(this.record.id, id, name, args, round);
    this.check();
    if (!fresh) {
      if (action.status === 'unknown' || action.status === 'dispatched')
        return this.finish('uncertain', '已有同编号动作，结果待核对。');
      if (replay) {
        this.receipt = { id, ...replay };
        return;
      }
      return this.feedback(call, { error: '相同编号已处理，缺少原始回执。请先核对历史记录，未再次执行。',
        status: action.status, result: action.result, retryBlocked: true });
    }
    if (revision !== this.revision) return this.rejectSuperseded(call);
    if (blocked) return this.rejectRepeat(call, { blocked });

    this.note({ type: 'progress', detail: '正在调用 ' + name, round });
    if (isBrowserTool(name)) {
      let rejection;
      try {
        const prepared = await this.browser.prepare(name, args, this.pages.current);
        call.clickTarget = prepared.clickTarget;
        call.permission = prepared.permission;
        if (isWriteTool(name) && !call.permission?.submissionKey)
          rejection = await this.pages.checkRepeat(call);
      } catch (error) {
        return this.fail(call, error, 'prepare');
      }
      this.check();
      if (rejection) return this.rejectRepeat(call, rejection);
    }
    return this.dispatch(call);
  }

  private async rejectSuperseded(call: Call) {
    await db.markAction(this.record.id, call.id, 'rejected', { summary: '用户追加了说明，旧操作未派发' });
    this.feedback(call, { error: '用户追加了说明，上一次建议的操作没有派发。' });
  }

  private async rejectRepeat(call: Call, rejection: RetryRejection) {
    this.recovery.clear();
    if ('changed' in rejection) {
      const summary = '已观察到先前操作后的变化，请先核对最新网页。此次未再次派发。';
      await db.markAction(this.record.id, call.id, 'rejected', { summary });
      return this.feedback(call, { summary });
    }
    const reason = rejection.blocked;
    await db.markAction(this.record.id, call.id, 'rejected', { summary: reason, targetRef: call.operation?.ref });
    this.feedback(call, { error: reason, retryBlocked: true, dispatched: false });
  }

  private async requestConfirmation(call: Call, { preview, repeat }: Authorization) {
    this.pending = call;
    await this.confirmation(call.id, true);
    this.check();
    const warning = repeat ? '此前已派发过相同操作。确认后将再次执行，请先核对是否需要重复。\n' : '';
    this.note({ type: 'confirmation', callId: call.id, preview: warning + preview, ...(call.name === 'dom_upload' && { upload: true }) });
  }

  async confirm(callId: string, approved: boolean, files?: unknown) {
    const call = this.pending;
    if (!call || call.id !== callId) throw new Error('确认已失效');
    if (approved && call.name === 'dom_upload') {
      if (!validFiles(files)) throw new Error('缺少本次用户选择的文件');
      call.attachments = files;
    }
    if (approved) await this.confirmation(callId, false);
    this.pending = undefined;
    this.check();
    if (!approved) {
      await db.markAction(this.record.id, callId, 'rejected');
      return this.finish('stopped', '用户拒绝了操作。');
    }
    return this.dispatch(call, true);
  }

  private async dispatch(call: Call, approved = false) {
    this.check();
    const { id, name, permission } = call;
    if (call.revision !== this.revision) return this.rejectSuperseded(call);
    if (permission?.review && !approved) return this.requestConfirmation(call, permission);
    try {
      const granted = await db.beginDispatched(this.record.id, id, permission?.submissionKey, approved && permission?.repeat);
      // Steering can arrive during the journal round trip. Do not yield between
      // this revision check and entering the browser's cancellable preflight.
      this.check();
      if (call.revision !== this.revision) return await this.rejectSuperseded(call);
      if (!granted) {
        await db.markAction(this.record.id, id, 'rejected');
        return this.reportFailure(call, '不可重复派发，请读取网页或历史核对先前结果。');
      }
      this.executing = call;
      if (isBrowserTool(name)) await this.executeBrowser(call);
      else await this.executeSession(call);
    } catch (error) {
      await this.recoverDispatch(call, error);
    } finally {
      this.executing = undefined;
    }
  }

  private async executeSession(call: Call) {
    let result;
    try {
      result = await executeSessionTool(call, {
        run: this.record, current: this.pages.current, outcomes: this.outcomes,
        rememberUrls: text => this.browser.rememberUrls(text), note: this.note, check: this.check,
      });
    } catch (error) {
      return this.fail(call, error, 'execute');
    }
    return this.succeed(call, result);
  }

  private async executeBrowser(call: Call) {
    const { name, args, permission, clickTarget } = call;
    const before = this.pages.current;
    const expected = this.repetition.expectations(call.operation, (args.waitForText as string[] | undefined) ?? []);
    let execution;
    try {
      if (name === 'dom_scan') {
        const result = await scanList(this.browser, before!, args, this.record.conversationId, () => {
          this.check();
          if (call.revision !== this.revision) throw Object.assign(new Error('扫描已停止'), { code: 'cancelled' });
        }, chrome.storage.session, { runId: this.record.id, callId: call.id });
        try {
          // A replay already checked the current page and never moved it.
          if (!result.replayed) await this.pages.refresh(call.notices);
        } catch (error) {
          if (result.acknowledge) {
            call.notices.push('批次尚未交付。先观察当前列表，用原条件和 cursor=latest 取回，不要重复翻页。');
            if (call.revision === this.revision) this.recovery.undelivered(result.data);
          }
          throw error;
        }
        if (result.acknowledge) this.scanDelivery = { id: call.id, acknowledge: result.acknowledge };
        return this.succeed(call, result, before);
      }
      execution = await this.browser.execute(name, args, permission?.preview, clickTarget?.ref, before, expected, call.attachments);
    } catch (error) {
      return this.fail(call, error, 'execute');
    }
    return this.succeed(call, this.pages.record(call, execution, expected), before);
  }

  private async succeed(call: Call, result: ToolResult, before?: PageObservations['current']) {
    const { id, name, operation, clickTarget, permission } = call;
    const { summary, data, image, observation, progress, scroll } = result;
    const target = clickDetails(clickTarget, result.receipt);
    type Evidence = { status?: string; verified?: boolean; screenshotMode?: string };
    const fact = data as (Evidence & { action?: Evidence; observation?: Evidence; dispatched?: boolean }) | undefined;
    const observationStatus = fact?.observation?.status ?? fact?.status;
    const screenshotMode = fact?.screenshotMode ?? fact?.action?.screenshotMode;
    const saved = await db.markAction(this.record.id, id, 'succeeded', {
      summary, ...(target && { target }),
      ...(typeof fact?.dispatched === 'boolean' && { dispatched: fact.dispatched }),
      ...(typeof fact?.action?.status === 'string' && { browserStatus: fact.action.status }),
      ...(typeof fact?.action?.verified === 'boolean' && { verified: fact.action.verified }),
      ...(typeof observationStatus === 'string' && { observationStatus }),
      ...(typeof screenshotMode === 'string' && { screenshotMode }),
      ...(name === assessmentTool.name && { actionId: call.args.actionId, outcome: call.args.outcome }),
      ...(observation && { observationId: observation.id }),
      ...(name === planTool.name && { note: data }),
      ...(scroll && { scroll }),
      ...(progress && { progress, targetRef: operation?.ref }),
    });
    const actionId = permission?.submissionKey ? this.outcomes.add(saved) : undefined;
    // Only emitted pages (never a private refresh) establish a return URL.
    if (observation?.page.url) this.browser.remember(observation.page.url, true);
    if (observation || image) this.outcomes.observed(id);
    this.repetition.succeeded(call.eventKey);
    if (operation) this.repetition.succeeded(operation.key);
    const advanced = call.revision === this.revision && isBrowserTool(name) &&
      await this.recovery.observed(call, result, before, this.pages.current);
    this.feedback(call, {
      summary, actionId, data, progress, page: observation?.page,
      ...(name === observationTool.name && { sourceObservationId: call.args.observationId }),
      ...(['dom_scan', 'dom_read', 'dom_find'].includes(name) && { step: call.round }),
      target: target && { ...target, rowHint: clickTarget?.rowHint },
    }, image, advanced);
  }

  // A missing journal reply can hide a committed grant or receipt. Keep any
  // terminal state, release an outstanding claim, and never replay the tool.
  private async recoverDispatch(call: Call, error: unknown) {
    const fallback = !this.executing ? 'rejected' : this.inflightWrite ? 'unknown' : 'failed';
    const detail = (this.inflightWrite ? '操作可能已发出，无法确认操作记录，请先核对结果。' : '') + errorText(error);
    try {
      const action = (await db.listActions(this.record.id)).find(a => a.callId === call.id);
      if (action?.status === 'dispatched' || action?.status === 'reserved')
        await db.markAction(this.record.id, call.id, fallback, { summary: detail });
    } finally {
      await this.finish(this.inflightWrite ? 'uncertain' : 'failed', detail);
    }
  }

  private async fail(call: Call, error: unknown, phase: 'prepare' | 'execute') {
    const { id, name, permission, notices } = call;
    const code = (error as { code?: string })?.code;
    const message = errorText(error);
    if (call.revision !== this.revision && (phase === 'prepare' || code === 'cancelled'))
      return this.rejectSuperseded(call);
    const write = phase === 'execute' && isWriteTool(name);
    if ((write || code === 'edit_blocked') &&
        ['dom_fill', 'dom_fill_batch', 'dom_selection', 'cdp_type', 'dom_select', 'dom_select_options'].includes(name) &&
        (code === 'edit_blocked' || code === 'edit_unverified' || code === 'unknown_result')) {
      const reason = code === 'edit_blocked' ? '填写已暂停' : '填写结果待核对';
      const detail = reason + '。' + message + '。本次填写未执行发送或提交。';
      await db.markAction(this.record.id, id, code === 'edit_blocked' ? 'failed' : 'unknown', {
        summary: detail, code, ...(phase === 'prepare' && { dispatched: false }),
      });
      return this.finish('paused', detail);
    }
    const unknown = write && (code === 'unknown_result' || code === 'origin_changed' || code === 'stale_document');
    const control = this.pages.current?.controls.find(c => c.ref === call.args.ref);
    const target = clickDetails(call.clickTarget) ?? (control && { role: control.role, label: control.label });
    const failed = await db.markAction(this.record.id, id, unknown ? 'unknown' : 'failed', {
      summary: message, code, target, ...(code === 'history_unavailable' && { dispatched: false }),
    });
    if (unknown) {
      if (!permission?.submissionKey || code !== 'unknown_result' || this.signal.aborted)
        return this.finish('uncertain', '动作已发出，结果待核对。' + message);
      this.outcomes.add(failed);
      this.pages.invalidate();
      notices.push('派发结果未知。先重新观察或查询记录，禁止重发。');
    } else if (code === 'origin_changed' || code === 'permission') {
      return this.finish('paused', message);
    } else if (code === 'stale_document' && !this.signal.aborted) {
      await this.pages.refresh(notices);
      notices.push('同源新文档已重新绑定，请用最新网页观察继续。');
    } else if (code === 'executor_unavailable' || code === 'unavailable') {
      this.browser.disable(name);
      notices.push('上一执行器不可用，该操作没有派发。请在可用工具中选择另一种方式完成它。');
    }
    this.reportFailure(call, message, code);
  }

  private reportFailure(call: Call, message: string, code?: string) {
    const { name, round, operation, notices } = call;
    const ref = operation?.ref ?? (typeof call.args.ref === 'string' ? call.args.ref.slice(0, 100) : '');
    const control = this.pages.current?.controls.find(item => item.ref === ref);
    const target = [(operation?.label || control?.label)?.slice(0, 80), ref].filter(Boolean).join(' ');
    const line = [name, target, message.slice(0, 250)].filter(Boolean).join(' · ');
    const key = operation?.key ?? call.eventKey;
    const page = isBrowserTool(name) ? this.pages.scope : undefined;
    const count = this.repetition.failure(key, code, message, `第 ${round} 轮 · ${line}`, page);
    notices.push(`第 ${round} 轮失败（累计 ${count} 次） ${line}`);
    const reason = this.repetition.blocked(key);
    if (isBrowserTool(name) && call.revision === this.revision) this.recovery.failed(call, code, !!reason);
    if (reason) notices.push(reason + '。请选择其他操作；没有可行路径时使用 report_partial_result 说明阻塞。');
    this.feedback(call, { error: message, code, target, failureCount: count, retryBlocked: !!reason,
      ...(code === 'history_unavailable' && { dispatched: false }) });
  }
}
