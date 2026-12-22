import { isElement } from './tree';

// Native and ARIA tables use the same logical coordinates. A DOM cellIndex
// ignores preceding spans, so it cannot identify a field in a merged row.
export const tableSelector = 'table,[role="grid"],[role="table"],[role="treegrid"]';
export const rowSelector = 'tr,[role="row"]';
export const cellSelector = 'td,th,[role="cell"],[role="gridcell"],[role="rowheader"],[role="columnheader"]';

type Cell = {
  node: HTMLElement;
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
};
type Row = { node: HTMLElement; index: number; header: boolean; cells: Map<number, Cell> };
type Layout = {
  rows: Map<HTMLElement, Row>; columns: number[]; truncated: boolean;
  headerTable?: HTMLElement; bodyTable?: HTMLElement;
};

function numberAttr(node: HTMLElement, key: string, fallback: number) {
  const value = Number(node.getAttribute(key));
  return Number.isSafeInteger(value) && value > 0 && value <= 2 ** 31 - 1 ? value : fallback;
}

function layout(table: HTMLElement): Layout {
  const rows = new Map<HTMLElement, Row>();
  const columns = new Set<number>();
  let truncated = false;
  let previous: Row | undefined;
  let group: Element | null = null;
  const nodes = Array.from(table.querySelectorAll<HTMLElement>(rowSelector))
    .filter(row => row.closest(tableSelector) === table);
  for (const node of nodes) {
    const section = node.closest('thead,tbody,tfoot,[role="rowgroup"]');
    const index = numberAttr(node, 'aria-rowindex', (previous?.index ?? 0) + 1);
    const cells = new Map<number, Cell>();
    if (section === group && previous && index > previous.index) {
      for (const [col, cell] of previous.cells)
        if (cell.row + cell.rowSpan > index) cells.set(col, cell);
    }
    group = section;
    const fields = isElement(node, HTMLTableRowElement) ? Array.from(node.cells)
      : Array.from(node.querySelectorAll<HTMLElement>(cellSelector)).filter(el => el.closest(rowSelector) === node);
    let column = numberAttr(node, 'aria-colindex', 1);
    for (const field of fields) {
      column = Math.max(column, numberAttr(field, 'aria-colindex', column));
      while (cells.has(column)) column++;
      const native = isElement(field, HTMLTableCellElement);
      let rowSpan = native && field.hasAttribute('rowspan') ? field.rowSpan : numberAttr(field, 'aria-rowspan', 1);
      if (rowSpan === 0 && isElement(node, HTMLTableRowElement) && isElement(section, HTMLTableSectionElement))
        rowSpan = section.rows.length - node.sectionRowIndex;
      const colSpan = native && field.hasAttribute('colspan') ? field.colSpan : numberAttr(field, 'aria-colspan', 1);
      const cell = { node: field, row: index, column, rowSpan, colSpan };
      // Bound expansion of untrusted spans. Keep sparse, virtual column
      // indices as indices, never use them as array allocation sizes.
      for (let n = 0; n < colSpan; n++) {
        if (columns.size >= 128 && !columns.has(column + n)) { truncated = true; break; }
        cells.set(column + n, cell);
        columns.add(column + n);
      }
      column += colSpan;
    }
    const header = !!node.closest('thead') || fields.length > 0 &&
      fields.every(field => field.matches('th:not([scope="row"]):not([role="rowheader"]),[role="columnheader"]'));
    previous = { node, index, header, cells };
    rows.set(node, previous);
  }
  return { rows, columns: [...columns].sort((a, b) => a - b), truncated };
}

// Some grid widgets render the header and scrollable rows in sibling tables.
// Only pair a dedicated header with one adjacent body in their own wrapper.
// Never zip arbitrary tables by column count or merge pinned column copies.
function parts(table: HTMLElement) {
  let branch = table;
  for (let depth = 0; depth < 4; depth++) {
    const group = branch.parentElement;
    if (!group || group.matches('body,html,' + tableSelector)) break;
    const peers = Array.from(group.querySelectorAll<HTMLElement>(tableSelector))
      .filter(candidate => !candidate.parentElement?.closest(tableSelector) ||
        candidate.parentElement?.closest(tableSelector) === group.closest(tableSelector));
    if (peers.length > 1) return peers.length === 2 ? peers : undefined;
    branch = group;
  }
}

function aligned(header: HTMLElement, body: HTMLElement) {
  const headName = header.getAttribute('aria-label');
  const bodyName = body.getAttribute('aria-label');
  if (headName && bodyName && headName !== bodyName) return false;
  const h = header.getBoundingClientRect();
  const b = body.getBoundingClientRect();
  // Account for independent, synchronized scroll containers. A scrolled body
  // may be positioned above its own fixed header in viewport coordinates.
  const position = (node: HTMLElement, rect: DOMRect) => {
    let left = rect.left, top = rect.top;
    for (let p = node.parentElement; p; p = p.parentElement) {
      left += p.scrollLeft;
      top += p.scrollTop;
    }
    return { left, top };
  };
  const a = position(header, h), z = position(body, b);
  return Math.abs(a.left - z.left) <= 8 && z.top > a.top && z.top - a.top - h.height <= 32;
}

// Shared by masking, row hints and reads so that a credential heading in a
// separate table also protects the matching data cells and mirrored values.
export function tableLayouts() {
  const raw = new WeakMap<HTMLElement, Layout>();
  const cache = new WeakMap<HTMLElement, Layout>();
  const read = (table: HTMLElement) => {
    if (!raw.has(table)) raw.set(table, layout(table));
    return raw.get(table)!;
  };
  return (table: HTMLElement) => {
    const hit = cache.get(table);
    if (hit) return hit;
    const single = read(table);
    cache.set(table, single);
    if (!single.rows.size) return single;
    const rows = [...single.rows.values()];
    if (!rows.every(row => row.header === rows[0]!.header)) return single;
    const pair = parts(table);
    if (!pair) return single;
    const [headerTable, bodyTable] = pair as [HTMLElement, HTMLElement];
    const head = read(headerTable), body = read(bodyTable);
    if (!head.rows.size || !body.rows.size || ![...head.rows.values()].every(row => row.header) ||
        [...body.rows.values()].some(row => row.header) || head.truncated || body.truncated ||
        head.columns.length !== body.columns.length || !head.columns.every((n, i) => n === body.columns[i]) ||
        !aligned(headerTable, bodyTable)) return single;
    const combined = {
      ...body, headerTable, bodyTable, rows: new Map([...head.rows, ...body.rows]),
    };
    cache.set(headerTable, combined);
    cache.set(bodyTable, combined);
    return combined;
  };
}
