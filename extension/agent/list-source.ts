import { isFilterRole, type Control, type PageObservation, type ScrollArea, type TableObservation } from '../browser/page';
import { BrowserActionError } from '../browser/document';
import { isPageParameter, pageNumber, pageQueries } from '../browser/page-number';
import type { Args } from '../browser/tools';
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
async function filterSnapshot(controls: Control[]): Promise<Filters> {
  const fields = controls.filter(c => !c.rowHint && isFilterRole(c.role));
  return Object.fromEntries(await Promise.all(fields.map(async c => [
    await hash([c.role, c.label, c.fieldIndex ?? c.ref]),
    await hash([c.value, c.checked, c.options?.filter(o => o.selected).map(o => o.value)]),
  ] as const)));
}

// A page transition may advance an evidenced page parameter, but cannot also
// switch paths, query terms or sort order. Keep no raw URL in the checkpoint.
async function route(url: string, number?: number) {
  const parsed = URL.parse(url);
  if (!parsed) return '';
  const [main, fragment = []] = pageQueries(parsed).map(params => [...params].filter(([key, value]) =>
    !number || !isPageParameter(key) || !/^\d+$/.test(value) || Number(value) !== number));
  return hash([parsed.origin, parsed.pathname, parsed.hash.split('?')[0], main, fragment]);
}

function resolve<T>(choices: T[], preferred: (item: T) => boolean) {
  return choices.find(preferred) ?? (choices.length === 1 ? choices[0] : undefined);
}

// Query identity is independent of the transport: it is safe to add a verified
// pager at the bottom of a scroll scan without throwing away previously read rows.
export function listSource(initial: PageObservation, args: Args, previous?: { pager?: Pager; area?: Area }) {
  const { limit, cursor, mode, nextRef, scrollTarget, ...criteria } = args;
  const paginate = mode === 'page' || mode === 'both';
  const scroll = mode === 'scroll' || mode === 'both';
  const visible = initial.scrollAreas?.find(a => a.target === scrollTarget);
  const area = visible ? { label: visible.label, target: visible.target } : previous?.area;
  if (scroll && (!area || area.target !== scrollTarget)) throw new Error('请指定当前列表的滚动区域');
  const requested = paginate ? initial.controls.find(c => c.ref === nextRef && c.pager) : undefined;
  const pager = requested ? { label: requested.label, role: requested.role } : previous?.pager;
  const boundResume = cursor && mode === 'both' && !nextRef && previous?.pager;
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
    const filters = await filterSnapshot(page.controls);
    const number = next?.pager?.page ?? page.pagination?.page ?? pageNumber(page.url);
    const identity = await hash([criteria, scroll ? 'vertical' : mode, area?.label,
      page.origin, table.kind, table.label, table.columns, table.columnIndexes, paginate && !scroll ? filters : null]);
    const content = await hash(table.rows.map(row => [row.index, row.cells]));
    const position = await hash([content, page.url, number, region?.top, filters]);
    return { page, table, next, area: region, number, content, position, identity, filters,
      route: await route(page.url, number) };
  }

  async function start(page: PageObservation) {
    const anchor = await read(initial);
    const current = await read(page);
    if (!anchor || !current || anchor.position !== current.position || anchor.identity !== current.identity ||
        (nextRef && current.next?.ref !== nextRef) || (scroll && visible && current.area?.target !== scrollTarget))
      throw new Error('列表未稳定或目标已变化，请重新观察列表');
    const vertical = current.table.verticalTarget;
    if (scroll && ((!visible && !fits(current)) || (vertical && vertical !== scrollTarget)))
      throw new Error('请使用当前表格对应的 verticalTarget');
    return current;
  }

  return { read, start, pager, area, paginate, scroll, singlePage: args.scope === 'single_page' };
}
