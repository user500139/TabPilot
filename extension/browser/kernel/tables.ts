import { maxScanRows, type ScrollArea, type TableObservation } from '../page';
import type { PageView } from './dom';
import { privateSelector } from './privacy';
import { newHandle, nodeLimit, type RefEntry } from './state';
import { rowSelector, tableSelector } from './table-layout';
import { visible } from './viewport';
import { composedClosest, composedParent, isElement } from './tree';

const cellLimit = 400;
const scanBudget = 128_000;

function targets(result: TableObservation, table: HTMLElement, view: PageView, areas: Map<HTMLElement, ScrollArea>) {
  for (let node: HTMLElement | null = table; node; node = composedParent(node)) {
    const area = areas.get(node);
    if (area?.maxLeft) result.scrollTarget ??= area.target;
    if (area?.max) result.verticalTarget ??= area.target;
  }
  if (view.doc.scrollWidth > view.doc.clientWidth) result.scrollTarget ??= 'document';
  if (view.doc.scrollHeight > view.doc.clientHeight) result.verticalTarget ??= 'document';
}

function coverage(
  result: TableObservation, table: HTMLElement, rendered: number,
  headers: number, indexed: boolean, splitHeader = false,
) {
  const first = result.rows[0]?.index;
  const last = result.rows.at(-1)?.index;
  const missingColumns = !!result.columnIndexes || (result.columnCount ?? 0) > result.columns.length;
  const partial = result.truncated || missingColumns || rendered > result.rows.length ||
    (result.rowCount ?? 0) > result.rows.length + headers || (indexed && !!first && first > headers + 1);
  result.coverage = {
    scope: partial ? 'window' : 'rendered', renderedRows: rendered,
    ...(first && { first, last }), indexed, headers,
    ...(splitHeader && { splitHeader }),
    ...(!result.kind && !result.columns.some(Boolean) && { missingHeaders: true }),
    ...(missingColumns && { missingColumns }),
    ...(composedClosest(table, '[aria-busy="true"]') && { busy: true }),
  };
}

// Only a continuous run of ordinary data rows has stable DOM coordinates.
// Ignore empty, zero-height sizing rows at the edges. Keep physical indices
// so merged cells still refer to their actual origin in the layout.
function domRange(table: HTMLElement, rows: { node: HTMLElement; index: number }[], view: PageView) {
  if (!isElement(table, HTMLTableElement) || rows.length > nodeLimit ||
      table.matches('[aria-rowcount],[role]:not([role=table])') ||
      table.querySelector('[aria-rowindex],[aria-posinset],[aria-setsize]')) return;
  const normal = (node: Element, display: string) => {
    const style = getComputedStyle(node);
    return style.display === display && style.transform === 'none' && style.translate === 'none' &&
      (style.position === 'static' || (style.position === 'relative' && !parseFloat(style.top)));
  };
  if (!normal(table, 'table') || !Array.from(table.tBodies).every(body => normal(body, 'table-row-group'))) return;
  const semantic = '[role],[aria-label],[aria-labelledby],[title],[tabindex],[onclick],[contenteditable]';
  let first = 0, last = 0;
  for (const { node, index } of rows) {
    if (!isElement(node, HTMLTableRowElement)) return;
    if (!node.textContent?.trim()) {
      if (node.getBoundingClientRect().height || node.matches(semantic) ||
          node.querySelector(':not(td,div,span),[rowspan],' + semantic)) return;
      continue;
    }
    if ((last && index !== last + 1) || !normal(node, 'table-row') || !visible(node)) return;
    first ||= index;
    last = index;
  }
  if (!first) return;
  const revisions = view.state.tableRevisions;
  const revision = revisions.get(table) ?? newHandle('t');
  revisions.set(table, revision);
  return { first, last, revision };
}

// Even an ordinary native table may be the moving slice of a virtual list.
// domRange checks coordinates and spacers inside the table. Check for
// external holders and lazy markers before using that range off screen.
function deferred(table: HTMLElement, areas: Map<HTMLElement, ScrollArea>) {
  const markers = '[aria-busy="true"],[data-virtualized],[data-virtual],[data-infinite-scroll],[data-lazy],'
    + '[data-loading]:not([data-loading="false"]),[class*="virtual" i],[class*="infinite-scroll" i],'
    + '[class*="skeleton" i],[class*="lazy-load" i],[role="progressbar"],progress:not([value])';
  if (getComputedStyle(table).contentVisibility !== 'visible' ||
      table.querySelector(markers) || composedClosest(table, markers)) return true;
  for (let holder = table.parentElement; holder; holder = holder.parentElement) {
    const style = getComputedStyle(holder);
    if (style.contentVisibility !== 'visible') return true;
    if (areas.get(holder)?.max) {
      // Virtualizers often reserve the total height outside the table.
      // More than a viewport of unexplained travel needs a real scroll.
      if (holder.scrollHeight - table.offsetHeight > holder.clientHeight || holder.querySelector(markers)) return true;
      break;
    }
    if (style.position === 'absolute' || style.transform !== 'none' || style.translate !== 'none') return true;
  }
  return false;
}

// Read the rendered cells of vertically visible rows, even when a horizontal
// scroller clips some columns. This never adds offscreen action handles.
export function collectTables(
  view: PageView, areaByNode: Map<HTMLElement, ScrollArea>, refs: Map<string, RefEntry>, scanTable?: number,
) {
  const { inViewport, safe, grid } = view;
  const tables: TableObservation[] = [];
  const rowRefs = new Map<Element, string[]>();
  for (const [ref, entry] of refs) {
    const row = entry.node.closest(rowSelector) ?? entry.node.closest('li,[role="listitem"]');
    if (!row) continue;
    const list = rowRefs.get(row) ?? [];
    list.push(ref);
    rowRefs.set(row, list);
  }
  // Bound the additional structured projection independently of page.text.
  let budget = 12000;
  let truncated = false;
  for (const table of view.queryAll<HTMLElement>(tableSelector)) {
    if (!inViewport(table) || composedClosest(table, privateSelector)) continue;
    if (tables.length >= 10 || budget <= 0) { truncated = true; break; }
    const layout = grid(table);
    if (!layout.columns.length || layout.headerTable === table) continue;
    const result: TableObservation = { columns: [], rows: [], truncated: layout.truncated };
    const texts = new Map<HTMLElement, string | null>();
    function bounded(value: string) {
      const limit = Math.min(cellLimit, Math.max(0, budget));
      budget -= Math.min(limit, value.length) + 3;
      if (value.length <= limit) return value;
      result.truncated = true;
      return value.slice(0, limit) + '…';
    }
    function text(cell: HTMLElement) {
      if (texts.has(cell)) return texts.get(cell)!;
      if (!visible(cell) || composedClosest(cell, privateSelector)) return null;
      const walker = cell.ownerDocument.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const parts: string[] = [];
      const source = cell.closest(tableSelector);
      if (source !== table && source !== layout.headerTable) return null;
      while (walker.nextNode()) {
        const parent = walker.currentNode.parentElement;
        const raw = walker.currentNode.nodeValue;
        if (!raw?.trim() || !parent || parent.closest(tableSelector) !== source ||
            parent.closest('script,style,template,noscript,textarea,select,[contenteditable],' + privateSelector) ||
            parent.closest('[aria-hidden="true"],[hidden],[inert]') ||
            !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        parts.push(raw);
      }
      const value = safe(parts.join(' ') || cell.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      texts.set(cell, value);
      return value;
    }

    const label = table.getAttribute('aria-label') || layout.headerTable?.getAttribute('aria-label') ||
      (isElement(table, HTMLTableElement) && table.caption && visible(table.caption) && text(table.caption));
    if (label) result.label = safe(label).slice(0, 120);
    targets(result, table, view, areaByNode);
    const headers = [...layout.rows.values()].filter(r => r.header && visible(r.node));
    if (layout.columns.some((n, i) => n !== i + 1)) result.columnIndexes = layout.columns;
    result.columns = layout.columns.map((column, index) => {
      const fields = new Set(headers.map(r => r.cells.get(column)?.node));
      for (const field of fields) {
        const direction = field?.getAttribute('aria-sort')?.toLowerCase();
        if (direction === 'ascending' || direction === 'descending' || direction === 'other')
          (result.sort ??= []).push({ column: index + 1, direction });
      }
      return bounded([...fields].map(field => field && text(field)).filter(Boolean).join(' / '));
    });
    const rowCount = Number(table.getAttribute('aria-rowcount'));
    const colCount = Number(table.getAttribute('aria-colcount'));
    if (rowCount > 0 && Number.isSafeInteger(rowCount)) result.rowCount = rowCount;
    if (colCount > 0 && Number.isSafeInteger(colCount)) result.columnCount = colCount;
    const data = [...layout.rows.values()].filter(row => !row.header);
    const merged = new Set<HTMLElement>();
    function append(row: typeof data[number], target: TableObservation) {
      const cells = layout.columns.map(column => {
        const field = row.cells.get(column);
        if (!field) {
          if (target === result) budget -= 3;
          return null;
        }
        const { node, row: start, column: origin, rowSpan, colSpan } = field;
        if ((rowSpan > 1 || colSpan > 1) && !merged.has(node)) {
          merged.add(node);
          (target.spans ??= []).push({ row: start, column: origin, rowSpan, colSpan });
        }
        const value = text(node);
        return value === null || target !== result ? value : bounded(value);
      });
      const controls = rowRefs.get(row.node);
      target.rows.push({ index: row.index, cells, ...(controls && { refs: controls }) });
      return cells;
    }
    for (const row of data) {
      if (!inViewport(row.node)) continue;
      if (result.rows.length >= 80 || budget <= 0) { result.truncated = true; break; }
      append(row, result);
    }
    const range = domRange(table, data, view);
    coverage(result, table, range ? range.last - range.first + 1 : data.length, headers.length, data.length > 0 &&
      data.every(row => row.node.hasAttribute('aria-rowindex')), !!layout.headerTable);
    if (range) result.coverage!.domRange = range;
    // Build the normal viewport first so other table indices, budgets, refs
    // and the fallback remain identical. Never return a partially expanded
    // table. Only the scanner asks for this private, one-table projection.
    function complete(): TableObservation | undefined {
      const status = result.coverage!;
      if (!range || status.renderedRows > maxScanRows || !result.rows.length ||
          result.truncated || status.busy || status.missingColumns || status.missingHeaders ||
          deferred(table, areaByNode)) return;
      const full: TableObservation = { ...result, rows: [] };
      delete full.spans;
      merged.clear();
      let left = scanBudget - full.columns.reduce((sum, name) => sum + name.length + 3, 0);
      for (const row of data) {
        if (row.index < range.first || row.index > range.last) continue;
        if (getComputedStyle(row.node).contentVisibility !== 'visible') return;
        const cells = append(row, full);
        if (!cells.some(Boolean)) return;
        for (const value of cells) {
          if (value === null || value.length > cellLimit || (left -= value.length + 3) < 0) return;
        }
      }
      if (full.rows.length !== status.renderedRows) return;
      full.coverage = { ...status, scope: 'rendered', first: range.first, last: range.last, wholeTable: true };
      return full;
    }
    if (result.rows.length || result.columns.some(Boolean))
      tables.push(scanTable === tables.length + 1 ? complete() ?? result : result);
    truncated ||= result.truncated;
  }
  // Present non-link lists to the same reader without mixing unrelated
  // containers. Keep navigation, nested lists and form fields out of the text.
  const lists = 'ul,ol,[role="list"]';
  for (const list of view.queryAll<HTMLElement>(lists)) {
    if (!inViewport(list) || composedClosest(list, privateSelector + ',nav,[role=navigation],' + tableSelector)) continue;
    const items = Array.from(list.querySelectorAll<HTMLElement>('li,[role=listitem]'))
      .filter(item => item.closest(lists) === list && !item.querySelector(lists));
    if (!items.length) continue;
    if (tables.length >= 10 || budget <= 0) { truncated = true; break; }
    const result: TableObservation = { kind: 'list', columns: ['text'], rows: [], truncated: false };
    const label = list.getAttribute('aria-label');
    if (label) result.label = safe(label).slice(0, 120);
    targets(result, list, view, areaByNode);
    for (const [i, item] of items.entries()) {
      if (!inViewport(item) || composedClosest(item, privateSelector) ||
          item.querySelector(privateSelector + ',input,textarea,select,[contenteditable]')) continue;
      if (result.rows.length >= 80 || budget <= 0) { result.truncated = true; break; }
      const walker = item.ownerDocument.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      const parts: string[] = [];
      while (walker.nextNode()) {
        const el = walker.currentNode.parentElement;
        if (!el || el.closest('script,style,[aria-hidden="true"],[hidden],[inert]') ||
            !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        parts.push(walker.currentNode.textContent ?? '');
      }
      const text = safe(parts.join(' ')).replace(/\s+/g, ' ').trim();
      const value = text.slice(0, Math.min(400, budget));
      if (value.length < text.length) result.truncated = true;
      budget -= value.length + 3;
      const index = Number(item.getAttribute('aria-posinset'));
      const count = Number(item.getAttribute('aria-setsize'));
      if (count > 0 && Number.isSafeInteger(count)) result.rowCount = count;
      const handles = rowRefs.get(item);
      result.rows.push({ index: index > 0 && Number.isSafeInteger(index) ? index : i + 1,
        cells: [value], ...(handles && { refs: handles }) });
    }
    coverage(result, list, items.length, 0, items.every(item => item.hasAttribute('aria-posinset')));
    if (result.rows.length) tables.push(result);
    truncated ||= result.truncated;
  }
  return { tables, truncated };
}
