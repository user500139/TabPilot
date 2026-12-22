import type { PageObservation, Screen } from '../browser/page';
import type { findInPage, readRange } from '../browser/kernel/reading';
import { isClickTool } from '../browser/effects';
import { numberedNext } from '../browser/pagination';
import { fingerprint } from '../history/action-descriptor';
import type { ScanData } from './list-scan';
import { manualCoverage, manualStep, type ManualCoverage } from './list-manual';
import { adjacent, listSource, sameSource, type ListWindow, type Pager } from './list-source';
import type { PreparedCall, ToolResult } from './page-observations';

type Continuation = { tool: string; hint: string; offset?: number; source?: string };
type RangeResult = ReturnType<typeof readRange | typeof findInPage>;
type Arrival = Pick<ListWindow, 'identity' | 'route' | 'filters' | 'number'> & { control?: Pager };
type ScanRoute = { source: number; arrival?: Arrival; boundary?: boolean; restart?: string };
type Gap = Pick<ListWindow, 'coverageKey' | 'pageSize'> & { reason: string };

// A scan goal survives a planning note, observation, or failed navigation.
// These are useful steps, but none of them accounts for the missing rows.
function coverageGap(scan: ScanData, singlePage: boolean) {
  if (!singlePage && (scan.coverage.firstPage ?? 1) > 1)
    return '扫描从第 ' + scan.coverage.firstPage + ' 页开始，尚未覆盖前面的分页。';
  if (scan.recovery === 'continue') return '仍有未读取的批次。';
  if (!singlePage && scan.recovery === 'next_page') return '当前分页已读到底，后续分页尚未核实。';
  return '尚未核实' + (singlePage ? '所选分页' : '列表') + '的完整范围。';
}

function changeMode(reason: string): Continuation | undefined {
  if (reason === 'unverified_pagination')
    return { tool: 'dom_observe', hint: '当前只读到已渲染行。检查列表和整页的滚动范围，滚到页末核实分页器，再按原条件从第一页开始扫描' };
  if (reason === 'need_scroll')
    return { tool: 'dom_scan', hint: '按原范围选择表格的 verticalTarget，清空 cursor，用 scroll 从页首核对' };
  if (reason === 'need_paging')
    return { tool: 'dom_scan', hint: '当前窗口未覆盖后续分页，请核对最新 pager，清空 cursor，用 page 从头核对' };
  if (reason === 'ambiguous_pager')
    return { tool: 'dom_observe', hint: '存在多个分页器，先用 dom_observe 核对所属列表，无法区分时不要猜测' };
}

function startOfList(page?: PageObservation): Continuation {
  const first = page?.pagination?.firstRef;
  const visible = first && page.controls.some(c => c.ref === first && !c.disabled && !c.blocked);
  return {
    tool: visible ? 'dom_click' : 'dom_observe',
    hint: (visible ? '核实最新 firstRef 属于该列表后用 dom_click 返回第 1 页' :
      '先用 dom_observe 查看当前分页器，必要时滚到分页器并核实返回第 1 页的控件') +
      '。确认页码为 1、筛选未变且内容已更新后，清空 cursor 重新 dom_scan，不要从中间页向后续扫',
  };
}

// Compare what the browser actually revealed. Handles, visit IDs, coordinates,
// model-authored queries and arbitrary URL changes cannot earn more time.
function content(page: PageObservation) {
  return [
    page.title, page.text, page.rows?.map(row => [row.label, row.value]),
    page.tables?.map(table => [table.columns, table.rows.map(row => row.cells)]),
    page.controls.map(c => [c.role, c.label, c.checked, c.pressed, c.selected, c.expanded, c.disabled]),
  ];
}

// Remember the verified transition across batches on this page. A stored
// handle could point somewhere else after a re-render, so never retain it.
async function arrival(
  route: ScanRoute, call: PreparedCall, before: PageObservation, after: PageObservation,
): Promise<Arrival | undefined> {
  if (after.busy || after.dialogCount) return;
  const { read } = listSource(before, { mode: 'current', source: route.source });
  const [from, to] = await Promise.all([read(before), read(after)]);
  if (!from || !to) return;
  if (route.restart) {
    if (!from.number || from.number <= 1 || to.number !== 1 || from.content === to.content ||
        !from.route || from.route !== to.route || !sameSource(from, to)) return;
  } else if (!adjacent(from, to)) return;
  const target = before.controls.find(c => c.ref === (call.clickTarget?.ref ?? call.args.ref));
  const control = target && !call.clickTarget?.uncertain && !target.disabled && !target.blocked && !target.rowHint &&
    target.label && !/^\d+$/.test(target.label) ? { role: target.role, label: target.label } : undefined;
  const { identity, filters, number } = to;
  return { identity, route: to.route, filters, number, control };
}

// The scan receipt may lack a nextRef even when ordinary navigation has
// succeeded. Re-check the live controls before suggesting another transition.
async function pageEnd(list: ScanRoute, page?: PageObservation, observed = false): Promise<Continuation | undefined> {
  if (page?.busy || page?.dialogCount) return;
  const prior = list.arrival;
  const manual = '确认控件仅用于翻页后，可用 dom_click 单独翻页。核实页码相邻、筛选不变且数据更新，再携带原 cursor 续扫';
  const inspect = {
    tool: 'dom_observe',
    hint: (prior ? '此列表已成功单独翻页。' : '已扫至本页末尾。') +
      '先用 dom_observe 核对当前页码和最新控件。' + manual,
  };
  if (!page) return prior && inspect;
  if (prior) {
    const view = await listSource(page, { mode: 'current', source: list.source }).read(page);
    if (!view || view.number !== prior.number || view.route !== prior.route || !sameSource(prior, view)) return;
  }
  const marked = page.controls.filter(c => c.pager);
  if (marked.length > 1) return;
  let candidate = marked[0] ?? numberedNext(page)?.control;
  if (!candidate && prior?.control) {
    const { role, label } = prior.control;
    const matches = page.controls.filter(c => c.role === role && c.label === label && !c.rowHint);
    if (matches.length > 1) return;
    candidate = matches[0];
  }
  if (!candidate && prior && !observed) return inspect;
  if (!candidate || candidate.disabled || candidate.blocked) return;
  if (!observed) return inspect;
  if (candidate.pager) return { tool: 'dom_scan',
    hint: '已确认下一页控件可用。用最新 nextRef、cursor 和原条件继续 dom_scan，需要逐页滚动时使用 both 模式' };
  if (!page.controlsTruncated) return { tool: 'dom_click', hint: manual };
}

// A continuation is evidence for a single request to reconsider a pause. It
// never authorizes or dispatches an action. Budget credit has a stricter rule:
// only a previously unseen result, at most once per model turn.
export class TurnRecovery {
  private seen = new Set<string>();
  private creditedRound?: number;
  private next?: Continuation;
  private list?: ScanRoute;
  private prompted = false;
  private gaps = new Map<string, Gap>();
  private manual?: ManualCoverage;
  private published = new WeakSet<PageObservation>();

  get incomplete() { return this.gaps.values().next().value?.reason; }

  undelivered(scan: ScanData) {
    if (scan.scope !== 'sample') this.gaps.set(scan.listId, { reason: '列表扫描批次未交付，请核实原列表后用 latest 取回。' });
  }

  reset() {
    this.clear();
    this.manual = undefined;
    this.published = new WeakSet();
    this.gaps.clear();
    this.prompted = false;
  }

  clear() {
    this.next = undefined;
    this.list = undefined;
  }

  // Only an outstanding scan goal can challenge a normal text answer.
  // The hint is produced locally, never copied from web or model prose.
  review() {
    if (!this.incomplete || this.prompted || !this.next) return;
    return { tool: this.next.tool, hint: '答复前核实用户要求的覆盖范围。' + this.incomplete +
      '枚举当前网页的匹配项默认覆盖当前筛选下的完整列表。' + this.next.hint +
      '。遵守用户范围和最新指示，禁止越权。若确实受阻，使用 report_partial_result 说明已核实范围和阻碍。' };
  }

  acknowledgeReview() {
    this.prompted = true;
  }

  reconsider(active: string[]) {
    if (this.prompted || !this.next || !active.includes(this.next.tool)) return;
    const hint = this.review()?.hint ?? this.next.hint + '。已覆盖用户要求的范围可直接答复。仅在授权范围内继续，用户要求停止、需要人工介入或仍受阻时可说明原因后暂停。';
    this.acknowledgeReview();
    return hint;
  }

  failed(call: PreparedCall, code: string | undefined, blocked: boolean) {
    const prior = this.list;
    this.clear();
    if (blocked || call.permission || code === 'unknown_result') return;
    if (call.name === 'dom_scan' && Number.isSafeInteger(call.args.source)) {
      const source = Number(call.args.source);
      this.list = prior?.source === source && call.args.cursor ? prior : { source };
      if (code === 'unverified_pager' && this.list.boundary) {
        this.next = { tool: 'dom_observe', hint: '批量翻页未派发。先用 dom_observe 核对当前分页器，确认可安全单次翻页时再核实页码并续扫' };
      }
    }
    if (call.name !== 'dom_observe' && (code === 'needs_observation' || code === 'stale_document'))
      this.next = { tool: 'dom_observe', hint: '可先用 dom_observe 获取最新控件和页面状态，核实先前操作，勿重复派发' };
  }

  private async credit(round: number, evidence: unknown, baseline?: unknown) {
    if (baseline) this.seen.add(await fingerprint(JSON.stringify(baseline)));
    const key = await fingerprint(JSON.stringify(evidence));
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.creditedRound === round) return false;
    this.creditedRound = round;
    this.prompted = false;
    return true;
  }

  private async scanned(call: PreparedCall, scan: ScanData, prior?: ScanRoute, page?: PageObservation) {
    const scope = call.args.scope === 'list_fixed' ? 'list' : call.args.scope ?? scan.scope;
    const source = Number(call.args.source);
    const singlePage = scope === 'single_page';
    if (scope !== 'sample') {
      // Use the original verified scan identity, never the page after a
      // private refresh. Older receipts need a best-effort reconstruction.
      const goal = scan.listId ?? (page && (await listSource(page,
        { ...call.args, mode: 'current', nextRef: '' }).read(page))?.goal) ?? 'unknown-' + call.id;
      const { coverageKey, pageSize } = scan;
      if (scan.complete) {
        this.gaps.delete(goal);
        // A larger (or smaller) page size starts a new scan, never a
        // continuation. Only its complete result can replace the old gap.
        if (scope === 'list' && coverageKey && pageSize && scan.coverage.firstPage === 1) {
          for (const [id, gap] of this.gaps)
            if (gap.coverageKey === coverageKey && gap.pageSize && gap.pageSize !== pageSize)
              this.gaps.delete(id);
        }
      } else {
        const gap = coverageGap(scan, singlePage);
        this.gaps.set(goal, { reason: gap, coverageKey, pageSize });
        if (!singlePage && (scan.coverage.firstPage ?? 1) > 1) {
          this.list = { source, restart: goal };
          this.next = startOfList(page);
        } else this.next = changeMode(scan.reason);
        if (this.next) {
          call.notices.push(gap + this.next.hint + '。');
          return false;
        }
      }
    }
    // A filtered batch can advance without matches. A new cursor value alone
    // does not mean we saw a new window of rows.
    const readMore = scan.progress.rows > 0 || scan.progress.pages > 0;
    // A long reset can fill an entire batch with verified movements. Keep
    // the continuation without granting more time for moving the viewport.
    if (!readMore && !(scan.steps > 0 && scan.reason === 'batch_limit')) return false;
    const advanced = readMore && await this.credit(call.round,
      ['scan', scan.coverage.throughRow, page ? content(page) : scan.rows.map(row => row.cells)]);
    if (scan.complete || scope === 'sample') {
      if (this.incomplete) this.next = { tool: 'dom_observe', hint: '本次只核实了另一范围，先核对原列表的覆盖情况' };
      return advanced;
    }
    if (!scan.cursor) return advanced;
    const arrived = call.args.cursor && prior?.source === source && prior.arrival?.number === scan.coverage.lastPage
      ? prior.arrival : undefined;
    if (scan.recovery === 'continue') {
      this.list = { source, arrival: arrived };
      this.next = { tool: call.name, hint: '本批已保存断点，可用最新引用、原条件及返回的 cursor 继续 dom_scan' };
    }
    if (scan.recovery === 'next_page' && (scan.reason === 'scroll_end' || scan.reason === 'pager_missing')) {
      this.list = { source, arrival: arrived, boundary: true };
      const visible = page?.controls.some(c => c.pager && c.ref === scan.nextRef);
      this.next = await pageEnd(this.list, page, visible);
      if (advanced && this.next) call.notices.push('若用户要求的范围尚未覆盖，' + this.next.hint + '。');
    }
    return advanced;
  }

  async observed(
    call: PreparedCall, result: ToolResult, before?: PageObservation, after?: PageObservation,
  ): Promise<boolean> {
    const { name, args, round } = call;
    const { data, progress } = result;
    const list = this.list, previous = this.next;
    this.clear();

    if (name === 'dom_scan') {
      const scan = data as ScanData;
      this.manual = await manualCoverage(call, scan, before, !!before && this.published.has(before));
      return this.scanned(call, scan, list, after);
    }

    const page = result.observation?.page;
    if (page) {
      this.published.add(page);
      if (this.manual) {
        const status = await manualStep(this.manual, call, result, before, page);
        if (status === 'complete') {
          this.gaps.delete(this.manual.goal);
          call.notices.push('已通过逐页观察核实第 1 页至末页，共 ' + this.manual.pages.length + ' 页。');
          this.manual = undefined;
          return this.credit(round, content(page), before && content(before));
        }
        if (status === 'invalid') this.manual = undefined;
      }
    }

    if (name === 'dom_read' || name === 'dom_find') {
      const range = data as RangeResult;
      const stream = await fingerprint(JSON.stringify([after?.url, args.kind, args.source, args.query, args.role]));
      if (range.nextOffset !== null && range.nextOffset > range.offset)
        this.next = { tool: name, hint: `本次只返回部分内容，可用 ${name} 按 nextOffset 续读`,
          offset: range.nextOffset, source: stream };
      if (previous?.tool !== name || previous.source !== stream || previous.offset !== range.offset) return false;
      const values = 'matches' in range ? range.matches.map(item => [item.role, item.preview])
        : 'options' in range ? range.options : range.text;
      return !!values.length && this.credit(round, [name, values]);
    }

    if (name === 'cdp_segment') {
      const segment = (data as { action?: { segment?: Screen['segment'] } })?.action?.segment;
      if (segment && segment.nextTop !== null && segment.nextTop > segment.top)
        this.next = { tool: name, hint: '截图仍有后续区域，可用 cdp_segment 按 nextTop 继续',
          offset: segment.nextTop, source: segment.target };
      return !!segment && previous?.tool === name && previous.source === segment.target && previous.offset === segment.top &&
        this.credit(round, [name, segment.top, after && content(after)]);
    }

    if (!progress) {
      // A passive check of the same view does not erase a recovery option.
      if ((previous || list) && before && after && before.url === after.url &&
          JSON.stringify(content(before)) === JSON.stringify(content(after))) {
        this.list = list;
        if (name === 'dom_observe' && list?.boundary) this.next = await pageEnd(list, after, true);
        else if (previous?.tool !== name) this.next = previous;
      }
      return false;
    }
    if (!before || !after || progress.outcome === 'unchanged' || progress.outcome === 'expectation_unmet' ||
        result.receipt?.delivery === 'different' || result.scroll?.moved === 0 ||
        (data as { dispatched?: boolean })?.dispatched === false) return false;

    const arrived = list && isClickTool(name) && !call.permission && await arrival(list, call, before, after);
    if (list && arrived) {
      if (list.restart) this.gaps.set(list.restart, { ...this.gaps.get(list.restart), reason: '已返回第 1 页，全列表仍待扫描。' });
      else this.list = { source: list.source, arrival: arrived };
      const hint = list.restart ? '已核实返回第 1 页且列表内容已变化，用空 cursor 和原条件开始全列表 dom_scan' :
        '已核实列表进入相邻下一页且数据已变化，核对筛选条件后可用原断点续扫。' +
        '无可用断点时先回到新页列表顶部，再用 dom_scan 的 scroll 模式单页核对，避免漏行';
      this.next = { tool: 'dom_scan', hint };
      call.notices.push(hint + '。');
    }
    return this.credit(round, content(after), content(before));
  }
}
