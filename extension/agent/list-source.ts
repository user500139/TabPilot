import { isFilterRole, type Control, type PageObservation, type ScrollArea, type TableObservation } from '../browser/page';
import { BrowserActionError } from '../browser/document';
import { isPageParameter, pageNumber, pageQueries, pageSizeKey } from '../browser/page-number';
import type { Args } from '../browser/tools';
import { columnPositions, query } from './list-query';
import { canonicalJson, fingerprint } from '../history/action-descriptor';

export const hash = async (data: unknown) => (await fingerprint(canonicalJson(data))).slice(0, 32);

export type Pager = Pick<Control, 'role' | 'label'>;
export type Area = Pick<ScrollArea, 'label' | 'target'>;
export type Filters = Record<string, string>;
export interface ListWindow {
  page: PageObservation;
  table: TableObservation;
  next?: Control;
  area?: ScrollArea;
  number?: number;
  position: string;
  content: string;
  identity: string;
  goal: string;
  coverageKey?: string;
  pageSize?: number;
  route: string;
  filters: Filters;
}

// A short final page may no longer need the scrolling container.
export function fits(window: ListWindow) {
  return !window.area && !window.table.verticalTarget && window.table.coverage?.scope === 'rendered';
}

export function sameSource(from: Pick<ListWindow, 'identity' | 'filters'>, to: ListWindow) {
  return from.identity === to.identity && Object.entries(to.filters)
    .every(([key, value]) => !from.filters[key] || from.filters[key] === value);
}

export function adjacent(from: ListWindow, to: ListWindow) {
  return !!from.route && !!from.number && to.number === from.number + 1 && to.content !== from.content &&
    to.route === from.route && sameSource(from, to);
}

function source(page: PageObservation, index: number): TableObservation | undefined {
  if (index) return page.tables?.[index - 1];
  return {
    columns: ['label', 'value', 'url'], truncated: page.truncated,
    rows: (page.rows ?? []).map(({ label, value, url }, i) => ({ index: i + 1, cells: [label, value, url] })),
  };
}

// Only compare the same field across observations. An ordinal in the complete
// document survives viewport changes, re-rendering and renewed action handles.
// Older observations have a stable per-node ref but no document-wide ordinal.
function filterKey(c: Control) {
  return hash([c.role, c.label, c.fieldIndex ?? c.ref]);
}

async function filterSnapshot(controls: Control[]): Promise<Filters> {
  const fields = controls.filter(c => !c.rowHint && isFilterRole(c.role));
  return Object.fromEntries(await Promise.all(fields.map(async c => [
    await filterKey(c),
    await hash([c.value, c.checked, c.options?.filter(o => o.selected).map(o => o.value)]),
  ] as const)));
}

// A page transition may advance an evidenced page parameter, but cannot also
// switch paths, query terms or sort order. Keep no raw URL in the checkpoint.
async function route(url: string, number?: number, resizeKey?: string) {
  const parsed = URL.parse(url);
  if (!parsed) return '';
  // Default page sizes often have no URL parameter until the first change.
  // Only the independent coverage comparison supplies a verified resizeKey.
  const [main, fragment = []] = pageQueries(parsed).map(params => [...params]
    .filter(([key, value]) => key !== resizeKey &&
      (!number || !isPageParameter(key) || !/^\d+$/.test(value) || Number(value) !== number)));
  return hash([parsed.origin, parsed.pathname, parsed.hash.split('?')[0], main, fragment]);
}

// This digest may only reconcile independent, whole-list scans. Cursor
// validation still includes the size, its URL parameter and the full filters.
async function coverageKey(page: PageObservation, number: number | undefined, base: unknown[], filters: Filters, path: string) {
  const size = page.pagination?.pageSize;
  if (!size || !path || !number || !Number.isSafeInteger(size.value) || size.value < 1 || page.pagination?.page !== number ||
      page.controlsTruncated || page.busy || page.dialogCount ||
      (size.queryKey && pageSizeKey(page.url, size.value) !== size.queryKey)) return;
  const explicit = pageQueries(new URL(page.url)).some(params => [...params.keys()].some(isPageParameter));
  if (explicit && pageNumber(page.url) !== number) return;
  // A similarly named business control is still a filter. Exclude only
  // the exact pager ref identified by the kernel, never a role or label.
  const fields = page.controls.filter(c => !c.rowHint && isFilterRole(c.role));
  if (fields.length !== Object.keys(filters).length ||
      fields.some(c => c.ref !== size.ref &&
        (c.labelTruncated || c.valueLength || c.selectionTruncated || c.value?.includes('[已隐藏]')))) return;
  const business = { ...filters };
  if (size.ref) {
    const controls = page.controls.filter(c => c.ref === size.ref);
    if (controls.length !== 1) return;
    if (fields.includes(controls[0]!)) delete business[await filterKey(controls[0]!)];
  }
  const normalized = size.queryKey ? await route(page.url, number, size.queryKey) : path;
  return hash([base, normalized, page.pagination?.total, business]);
}

export async function compatibleResize(before: PageObservation, after: PageObservation, source: number): Promise<boolean> {
  if (!source || before.pagination?.page !== 1 || after.pagination?.page !== 1) return false;
  const { read } = listSource(before, { source, scope: 'list', mode: 'current' });
  const [from, to] = await Promise.all([read(before), read(after)]);
  return !!from?.coverageKey && from.coverageKey === to?.coverageKey && from.pageSize !== to.pageSize;
}

// A private scan can expand the observed window of a native table. Its
// contents then have a different digest. Match the exact physical table,
// viewport, navigation and every previously visible row before accepting it.
function expandedWindow(anchor: ListWindow, current: ListWindow) {
  const from = anchor.table.coverage, to = current.table.coverage;
  const range = from?.domRange;
  if (from?.scope !== 'window' || anchor.table.truncated || !range?.revision || !to?.wholeTable || to.scope !== 'rendered' ||
      to.domRange?.revision !== range.revision || to.domRange.first !== range.first || to.domRange.last !== range.last ||
      from.renderedRows !== to.renderedRows || from.headers !== to.headers || from.indexed !== to.indexed ||
      current.table.truncated || to.missingColumns || to.renderedRows !== range.last - range.first + 1 ||
      current.table.rows.length !== to.renderedRows ||
      !current.table.rows.every((row, index) => row.index === range.first + index &&
        row.cells.length === current.table.columns.length && row.cells.every(cell => cell !== null))) return false;
  if (anchor.goal !== current.goal || anchor.page.url !== current.page.url || anchor.page.pageVisit !== current.page.pageVisit ||
      anchor.number !== current.number || anchor.area?.target !== current.area?.target || anchor.area?.top !== current.area?.top ||
      anchor.page.scrollY !== current.page.scrollY || anchor.page.scrollX !== current.page.scrollX ||
      anchor.table.verticalTarget !== current.table.verticalTarget || anchor.table.scrollTarget !== current.table.scrollTarget)
    return false;
  for (const target of [anchor.table.scrollTarget, anchor.table.verticalTarget]) {
    if (!target) continue;
    const old = anchor.page.scrollAreas?.find(a => a.target === target);
    const fresh = current.page.scrollAreas?.find(a => a.target === target);
    if (old?.left !== fresh?.left || old?.top !== fresh?.top) return false;
  }
  return anchor.table.rows.every(row => {
    const full = current.table.rows[row.index - range.first];
    return full && JSON.stringify(full.cells) === JSON.stringify(row.cells);
  });
}

function resolve<T>(choices: T[], preferred: (item: T) => boolean) {
  return choices.find(preferred) ?? (choices.length === 1 ? choices[0] : undefined);
}

// Query identity is independent of the transport: it is safe to add a verified
// pager at the bottom of a scroll scan without throwing away previously read rows.
export function listSource(initial: PageObservation, args: Args,
  previous?: { pager?: Pager; area?: Area; delivery?: unknown }) {
  // Keeping the original page size changes the traversal, not the business query.
  if (args.scope === 'list_fixed') args = { ...args, scope: 'list' };
  const { cursor, mode, nextRef, scrollTarget } = args;
  const paginate = mode === 'page' || mode === 'both';
  const scroll = mode === 'scroll' || mode === 'both';
  const visible = initial.scrollAreas?.find(a => a.target === scrollTarget);
  const area = visible ? { label: visible.label, target: visible.target } : previous?.area;
  if (scroll && (!area || area.target !== scrollTarget)) throw new Error('请指定当前列表的滚动区域');
  const requested = paginate ? initial.controls.find(c => c.ref === nextRef && c.pager) : undefined;
  const pager = requested ? { label: requested.label, role: requested.role } : previous?.pager;
  // With no visible pager a page-only call may replay saved rows, but
  // must not dispatch a fresh click from a historical handle.
  const boundResume = cursor && !nextRef && previous?.pager && (mode === 'both' || previous.delivery);
  if (paginate && !requested && !boundResume)
    throw new BrowserActionError('unverified_pager',
      '未识别到可批量翻页的下一页控件。此次未点击，请重新观察。确认能安全单次翻页时，可核实相邻页后用原断点续扫。');
  if (requested && previous?.pager && (previous.pager.label !== requested.label || previous.pager.role !== requested.role))
    throw new Error('分页控件已变化，请核对后重新开始');

  async function read(page: PageObservation): Promise<ListWindow | undefined> {
    const table = source(page, Number(args.source));
    if (!table || !table.rows.length || table.coverage?.busy) return;
    const pagers = page.controls.filter(c => c.pager && (!pager || c.label === pager.label && c.role === pager.role));
    const next = resolve(pagers, c => c.ref === nextRef);
    const regions = scroll ? page.scrollAreas?.filter(a => a.label === area?.label) ?? [] : [];
    const region = resolve(regions, a => a.target === (table.verticalTarget ?? scrollTarget));
    const number = next?.pager?.page ?? page.pagination?.page ?? pageNumber(page.url);
    const columns = columnPositions(table.columns, (args.columns ?? []) as string[]);
    const base: unknown[] = [query(args, columns), page.origin, table.kind, table.label, table.columns, table.columnIndexes];
    if (table.sort) base.push(table.sort);
    const pageSize = page.pagination?.pageSize?.value;
    const strict = pageSize === undefined ? base : [...base, pageSize];
    const [filters, path, content] = await Promise.all([
      filterSnapshot(page.controls), route(page.url, number), hash(table.rows.map(row => [row.index, row.cells])),
    ]);
    // Keep the original goal through verified viewport and page transitions.
    // A fresh scan must match the route, table and observed filters to close it.
    const [identity, goal, position, coverage] = await Promise.all([
      hash([strict, args.keyColumn, columns, scroll ? 'vertical' : mode, area?.label, paginate && !scroll ? filters : null]),
      hash([strict, path, filters, args.scope === 'single_page' ? number : null]),
      hash([content, page.url, number, region?.top, filters]),
      args.scope === 'list' && args.source ? coverageKey(page, number, base, filters, path) : undefined,
    ]);
    return { page, table, next, area: region, number, content, position, identity, goal, filters, route: path,
      coverageKey: coverage, pageSize };
  }

  async function start(page: PageObservation) {
    const anchor = await read(initial);
    const current = await read(page);
    if (!anchor || !current || anchor.identity !== current.identity ||
        (anchor.position !== current.position && !expandedWindow(anchor, current)) ||
        (nextRef && current.next?.ref !== nextRef) || (scroll && visible && current.area?.target !== scrollTarget))
      throw new Error('列表未稳定或目标已变化，请重新观察列表');
    const vertical = current.table.verticalTarget;
    if (scroll && ((!visible && !fits(current)) || (vertical && vertical !== scrollTarget)))
      throw new Error('请使用当前表格对应的 verticalTarget');
    return current;
  }

  return { read, start, pager, area, paginate, scroll, singlePage: args.scope === 'single_page' };
}
