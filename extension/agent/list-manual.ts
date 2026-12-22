import type { PageObservation } from '../browser/page';
import { numberedNext, pageLabel } from '../browser/pagination';
import type { PreparedCall, ToolResult } from './page-observations';
import type { ScanData } from './list-scan';
import { wholePage } from './list-rows';
import { adjacent, listSource, type ListWindow } from './list-source';

// Manual navigation is allowed to finish a scan only through a fresh chain of
// whole, model-visible pages. Keep digests, not page contents or action refs.
export type ManualCoverage = {
  goal: string;
  source: number;
  identity: string;
  pages: string[];
};

function windowFor(page: PageObservation, source: number) {
  return listSource(page, { mode: 'current', source }).read(page);
}

function completeSlice(view: ListWindow) {
  const { page, table, number, next } = view;
  return !!view.route && !!number && !page.busy && !page.dialogCount && !page.controlsTruncated &&
    (!page.pagination || page.pagination.page === number) && (!next?.pager?.page || next.pager.page === number) &&
    wholePage(table) && table.rows.every(row => row.cells.every(cell => cell !== null && !cell.includes('[已隐藏]')));
}

export async function manualCoverage(call: PreparedCall, scan: ScanData, before?: PageObservation, visible = false) {
  const source = Number(call.args.source);
  if (!before || scan.complete || scan.scope !== 'list' || !source || !scan.listId) return;
  const anchor = await listSource(before, { ...call.args, mode: 'current', nextRef: '', scrollTarget: '' }).read(before);
  if (!anchor || anchor.goal !== scan.listId) return;
  // Bind the scan's query once. Subsequent observations must match the same
  // route, table, headers, source index and exact observed UI filters.
  const initial = await windowFor(before, source);
  if (!initial) return;
  const pages = visible && initial.number === 1 && completeSlice(initial) ? [initial.content] : [];
  return { goal: scan.listId, source, identity: initial.goal, pages };
}

function clickedNext(call: PreparedCall, result: ToolResult, from: ListWindow) {
  const ref = call.clickTarget?.ref ?? call.args.ref;
  const target = from.page.controls.find(control => control.ref === ref);
  if (!['dom_click', 'pw_click', 'cdp_click'].includes(call.name) || call.permission || call.clickTarget?.uncertain || !target ||
      target.blocked || target.disabled || target.rowHint || result.receipt?.delivery === 'different' ||
      (result.data as { dispatched?: boolean })?.dispatched === false || !result.progress ||
      ['unchanged', 'expectation_unmet'].includes(result.progress.outcome) ||
      !from.next || from.next.disabled || from.page.offscreenPager) return false;
  if (target === from.next) return true;
  const strip = numberedNext(from.page);
  return strip?.control === from.next && strip.members.includes(target) &&
    pageLabel(target.label) === strip.page + 1;
}

export async function manualStep(
  state: ManualCoverage, call: PreparedCall, result: ToolResult, before: PageObservation | undefined, page: PageObservation,
) {
  const to = await windowFor(page, state.source);
  if (!to || to.goal !== state.identity || !completeSlice(to)) return 'invalid';
  const { pages } = state;
  // Looking again at the same whole table does not advance the chain.
  const unchanged = to.number === pages.length && to.content === pages.at(-1);
  if (!pages.length && to.number === 1) pages.push(to.content);
  else if (!unchanged) {
    const from = before && await windowFor(before, state.source);
    if (!from || from.goal !== state.identity || from.number !== pages.length || from.content !== pages.at(-1) ||
        !completeSlice(from) || !adjacent(from, to) || pages.includes(to.content) || !clickedNext(call, result, from))
      return 'invalid';
    pages.push(to.content);
  }
  if (pages.length > 1 && to.next?.disabled && !page.offscreenPager) {
    const strip = numberedNext(page);
    if (!strip?.members.some(c => (pageLabel(c.label) ?? 0) > pages.length)) return 'complete';
  }
  return 'continue';
}
