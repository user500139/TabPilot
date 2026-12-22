import type { BrowserResult, ClickReceipt, ClickTarget, PageObservation, ScrollReceipt } from '../browser';
import type { Authorization, BrowserSession } from './browser-session';
import type { ToolRequest } from './protocol';
import { eventKey, type Operation, type Progress, type RepetitionDetector } from './repetition';

export type PreparedCall = ToolRequest & {
  notices: string[];
  operation?: Operation;
  clickTarget?: ClickTarget;
  permission?: Authorization;
};

export type RetryRejection = { blocked: string } | { changed: true };
type Execution = Awaited<ReturnType<BrowserSession['execute']>>;
type Scroll = Omit<ScrollReceipt, 'target'>;
export type ToolResult = BrowserResult & {
  observation?: { id: number; page: PageObservation };
  scroll?: Scroll;
  progress?: Progress;
};

function clickSummary(name: string, click: ClickTarget, receipt?: ClickReceipt) {
  const label = '「' + (click.label || click.ref) + '」';
  const actual = receipt?.actual ? '「' + receipt.actual.label + '」' : '其他元素';
  if (receipt?.delivery === 'matched') return '点击命中' + label;
  if (receipt?.delivery === 'different') return '预检目标为' + label + '，实际命中' + actual + '，请重新观察';
  return name === 'cdp_click' ? '预检目标为' + label + '，实际命中未确认' : '已向' + label + '发出点击';
}

function progressHint(progress?: Progress) {
  if (progress?.outcome === 'expectation_unmet') {
    return `；同一操作未达预期累计 ${progress.count} 次` +
      (progress.blocked ? '，已停止重试，请换用其他操作或报告进展' : '，请核对目标和所在行，尝试其他入口');
  }
  if (progress?.evidence) return '；' + progress.evidence;
  return progress?.warning ? '；该操作多次得到相同页面观察，请核查目标或换一种方式' : '';
}

function scrollSummary(scroll: Scroll) {
  const direction = scroll.axis === 'x' ? '横向' : '纵向';
  return scroll.moved
    ? `实际${direction}滚动 ${scroll.moved}px（${scroll.before} → ${scroll.after}，最大 ${scroll.max}）`
    : `${direction}未移动（位置 ${scroll.after}，最大 ${scroll.max}），请检查滚动区域和边界`;
}

// Keep the complete snapshot in the journal. Only permit a short model
// receipt when every other field, table, message, scroll position and link
// is still present and unchanged, including the refs the model can reuse.
function fieldOnly(before: PageObservation, after: PageObservation, refs: Set<string>) {
  if (!refs.size) return false;
  const fields = after.controls.filter(c => refs.has(c.ref));
  if (fields.length !== refs.size || fields.some(c => c.truncated || c.selectionTruncated ||
      !before.controls.some(previous => previous.ref === c.ref))) return false;
  const focusedTarget = fields.some(c => c.focused);
  function rest(page: PageObservation) {
    const controls = page.controls.map(control => {
      if (!refs.has(control.ref)) {
        if (page !== before || !focusedTarget || !control.focused) return control;
        // Moving focus to the edited field also clears the old caret.
        const { selection, focused, ...inactive } = control;
        return inactive;
      }
      const { value, selection, focused, options, ...other } = control;
      return { ...other, options: options?.map(({ selected, ...option }) => option) };
    });
    return JSON.stringify({ ...page, controls });
  }
  return rest(before) === rest(after);
}

// Keep only the latest page. Private refreshes inform retry decisions but never
// allocate a model-visible ID. Historical reads do not replace the live page.
export class PageObservations {
  private page?: PageObservation;
  private count = 0;

  constructor(private browser: BrowserSession, private repetition: RepetitionDetector) {}

  get current() { return this.page; }
  get recorded() { return this.count > 0; }
  get scope() { return this.browser.scope(this.page); }
  invalidate() { this.page = undefined; }

  private remember(page: PageObservation, notices: string[]) {
    this.page = page;
    for (const evidence of this.repetition.observe(this.scope, page))
      notices.push('后续观察已核实先前操作的进展：' + evidence);
    for (const control of page.controls) if (control.href) this.browser.remember(control.href);
  }

  async refresh(notices: string[] = []) {
    this.remember(await this.browser.read(), notices);
  }

  // Late evidence can resolve a previous miss. Do not repeat an operation
  // against a different target or after observing the expected change.
  async checkRepeat(call: PreparedCall): Promise<RetryRejection | undefined> {
    const identify = () => this.repetition.operation(this.scope, call.name, call.args, this.page, call.clickTarget);
    call.operation = identify();
    const { key } = call.operation;
    const blocked = this.repetition.blocked(key);
    if (blocked) return { blocked };
    if (!this.repetition.pending(key)) return;
    await this.refresh(call.notices);
    if (!this.repetition.pending(key) || identify().key !== key) return { changed: true };
    const reason = this.repetition.progressBlock(key);
    if (reason) return { blocked: reason };
  }

  record(call: PreparedCall, execution: Execution, expected: string[]): ToolResult {
    const { name, args, round, notices } = call;
    const { result, after, followed } = execution;
    if (after) return this.afterWrite(call, result, after, expected, followed);
    if (name === 'dom_wait') {
      const { page, ...status } = result.data as { page: PageObservation; status: string };
      this.remember(page, notices);
      const id = ++this.count;
      return { ...result, data: { ...status, observationId: id }, observation: { id, page } };
    }
    if (name !== 'dom_observe' && name !== 'cdp_find_clickables') return result;

    const page = result.data as PageObservation;
    this.remember(page, notices);
    const id = ++this.count;
    const { count, warning } = this.repetition.unchangedRead(round, eventKey(this.scope, name, args), page);
    const summary = result.summary + (warning ? `；近 20 轮已读到相同结果 ${count} 次，请核查操作目标或换一种方式` : '');
    return { ...result, summary, data: { observationId: id }, observation: { id, page } };
  }

  private afterWrite(
    call: PreparedCall, result: BrowserResult, after: NonNullable<Execution['after']>, expected: string[], followed: boolean,
  ): ToolResult {
    const { name, args, operation, round, clickTarget, notices } = call;
    const { observation: page, status, evidence } = after;
    const before = this.page;
    const changed = before ? JSON.stringify(before) !== JSON.stringify(page) : undefined;
    let progress: Progress | undefined;
    if (operation && before) {
      progress = operation.page === this.browser.scope(page)
        ? this.repetition.afterWrite(operation, before, page, status, expected, round)
        : { outcome: 'navigated' };
    }
    let cycle = 0;
    if (progress?.outcome === 'navigated' && before)
      cycle = this.repetition.navigation(before, page, clickTarget);
    else this.repetition.resetRoutes();

    this.remember(page, notices);
    const id = ++this.count;
    if (status === 'matched') notices.push('网页出现预期文字 ' + evidence.join(' ').slice(0, 400));
    if (!followed && before?.url && page.url !== before.url && page.history?.back === false)
      notices.push('当前无法通过同源历史后退。' + this.browser.returnHint(page.url, before.url));
    const control = ['dom_fill', 'dom_select', 'dom_select_options', 'dom_selection', 'cdp_type'].includes(name)
      ? page.controls.find(item => item.ref === args.ref) : undefined;
    const field = control && {
      ref: control.ref, label: control.label, value: control.value, valueLength: control.valueLength,
      ...(control.value !== undefined && control.value === args.value && !control.truncated &&
        (name === 'dom_fill' && args.mode === 'replace' || name === 'cdp_type') && { valueMatchesRequest: true }),
      focused: control.focused, selection: control.selection, selected: control.options?.filter(option => option.selected),
      truncated: control.truncated, selectionTruncated: control.selectionTruncated,
    };
    const refs = name === 'dom_fill_batch' ? (args.fields as { ref: string }[]).map(f => f.ref)
      : control ? [control.ref] : [];
    const onlyFieldChanged = refs.length > 0 && before && !followed && !call.permission?.submissionKey &&
      !(name === 'dom_fill' && args.mode === 'replace' && !field?.valueMatchesRequest) &&
      status === 'observed' && (result.data as { verified?: boolean })?.verified === true &&
      fieldOnly(before, page, new Set(refs));
    const data = {
      observationId: id,
      action: result.data,
      dispatched: (result.data as { dispatched?: boolean } | undefined)?.dispatched ?? true,
      pageChanged: changed,
      ...(onlyFieldChanged && { fieldOnly: true }),
      observation: { status, evidence, ...(field && { field }) },
    };

    let summary = status === 'matched' ? '已观察到预期文字'
      : status === 'timed_out' ? '等待到期，未观察到指定的新文字' : '已读取操作后的页面';
    let scroll: Scroll | undefined;
    if (name === 'dom_scroll') {
      const { target: _handle, ...receipt } = result.data as ScrollReceipt;
      scroll = receipt;
      summary = scrollSummary(scroll);
    } else if (call.permission?.submissionKey) summary = '已派发一次，请根据后续观察判断实际结果。 ' + summary;
    else if (['dom_fill','dom_fill_batch','cdp_type','dom_history','cdp_segment'].includes(name)) summary = result.summary + ' ' + summary;
    if (['dom_upload','cdp_download','cdp_dialog'].includes(name)) summary = result.summary + '。' + summary;
    if (followed) summary = '已切换到此操作打开的同源新标签页。' + summary;
    if (clickTarget) summary = clickSummary(name, clickTarget, result.receipt) + '。' + summary;
    summary += progressHint(progress);
    if (cycle >= 2) summary += '；检测到重复跳转，未见新结果。请回读原列表并切换到其他对象或入口';
    return { ...result, summary, data, observation: { id, page }, progress, scroll };
  }
}
