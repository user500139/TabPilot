import type { TableObservation } from '../browser/page';
import type { Args } from '../browser/tools';
import { hash } from './list-source';
import { columnPositions } from './list-query';

type Match = { page: number; index: number; cells: (string | null)[] };

export interface RowState {
  offset: number;
  lastPage?: number;
  pages: string[];
  seen: Record<string, string>;
  // Only the digest of a projected tuple survives across batches.
  occurrences?: Record<string, number>;
  scanned: number;
  matched: number;
  duplicates: number;
  conflicts: number;
  skipped: number;
  lastIndex: number;
  domRange?: NonNullable<TableObservation['coverage']>['domRange'];
  warnings: string[];
  // Persist only unacknowledged matches, with the browser's redaction applied.
  buffer: Match[];
}

export function warn(state: RowState, code: string) {
  if (!state.warnings.includes(code)) state.warnings.push(code);
}

// An explicit ARIA count has its own gap and tail checks. For native
// tables require the same physical coordinates through the entire page.
export function verifiedRows(state: RowState, table: TableObservation) {
  if (table.coverage?.indexed && table.rowCount) return state.lastIndex === table.rowCount;
  const saved = state.domRange, range = table.coverage?.domRange;
  return !!saved && !!range && saved.revision === range.revision && saved.first === range.first &&
    saved.last === range.last && state.lastIndex === range.last &&
    table.coverage?.renderedRows === range.last - range.first + 1;
}

// A single observation can prove a whole pagination slice only when every
// rendered row is present and both the physical and declared bounds agree.
export function wholePage(table: TableObservation) {
  const { coverage, rows, rowCount } = table;
  if (!coverage || coverage.scope !== 'rendered' || coverage.busy || coverage.missingColumns ||
      table.truncated || !rows.length || coverage.renderedRows !== rows.length ||
      (coverage.indexed && !rowCount)) return false;
  const first = coverage.domRange?.first ?? coverage.headers + 1;
  const last = first + rows.length - 1;
  return (!rowCount || rowCount === last) && (!coverage.domRange || coverage.domRange.last === last) &&
    (coverage.first === undefined || coverage.first === first) && (coverage.last === undefined || coverage.last === last) &&
    rows.every((row, i) => row.index === first + i && row.cells.length === table.columns.length);
}

// A final viewport need not contain the entire table. trackRange and
// consume have checked continuity across the earlier windows of this page.
export function consumedPage(state: RowState, table: TableObservation) {
  if (state.warnings.length || !state.offset || state.offset !== table.rows.length ||
      state.lastIndex !== table.rows.at(-1)?.index || table.truncated || table.coverage?.busy ||
      table.coverage?.missingColumns || (table.rowCount && state.lastIndex !== table.rowCount)) return false;
  return wholePage(table) || (table.coverage?.scope === 'window' && verifiedRows(state, table));
}

function trackRange(state: RowState, table: TableObservation) {
  const { coverage } = table;
  const range = coverage?.domRange;
  if (!state.lastIndex) state.domRange = range;
  const saved = state.domRange;
  if (saved && (saved.revision !== range?.revision || saved.first !== range.first || saved.last !== range.last)) {
    delete state.domRange;
    warn(state, 'unverified_window');
  }
  if (range && (coverage?.renderedRows !== range.last - range.first + 1 ||
      table.rows.some(row => row.index < range.first || row.index > range.last))) warn(state, 'unverified_window');
  if (coverage?.scope === 'window' && !range && !(coverage.indexed && table.rowCount))
    warn(state, 'unverified_window');
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

export function projection(table: TableObservation, args: Args) {
  const columns = columnPositions(table.columns, args.columns as string[]);
  if (columns.some(i => i < 0))
    throw new Error('列名不存在或有重复，请用 #1、#2 等列序号');
  if (columns.some(i => i >= table.columns.length) ||
      Math.max(Number(args.keyColumn), Number(args.filterColumn)) > table.columns.length)
    throw new Error('列序号超出当前表格范围');
  if (Number(args.minOccurrences) > 1 && columns.includes(Number(args.keyColumn) - 1))
    throw new Error('分组列不能同时是唯一行键。没有其他唯一行键时将 keyColumn 设为 0。');
  const number = (text: string) => {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return NaN;
    const value = Number(text);
    return Math.abs(value) > Number.MAX_SAFE_INTEGER ? NaN : value;
  };
  const value = String(args.value);
  const operand = number(value);
  if (args.filterColumn && !['contains', 'equals', 'not_equals'].includes(String(args.operator)) && !Number.isFinite(operand))
    throw new Error('数值筛选需要有效的数值');
  function matches(cells: Match['cells']) {
    if (!args.filterColumn) return true;
    const text = cells[Number(args.filterColumn) - 1];
    if (text == null || text.includes('[已隐藏]')) return;
    if (args.operator === 'contains') return text.includes(value);
    if (args.operator === 'equals') return text === value;
    if (args.operator === 'not_equals') return text !== value;
    const actual = number(text.trim());
    if (!Number.isFinite(actual)) return;
    switch (args.operator) {
      case 'gt': return actual > operand;
      case 'gte': return actual >= operand;
      case 'lt': return actual < operand;
      case 'lte': return actual <= operand;
    }
  }
  return { columns, matches };
}

export function rowBatch(state: RowState, table: TableObservation, args: Args, scroll: boolean, check: () => void) {
  const { columns, matches } = projection(table, args);
  const output = columns.map(i => table.columns[i]!);
  if (bytes(output) > 1800) throw new Error('列名较长，请指定需要读取的列');
  let size = bytes(state.buffer);
  const threshold = Number(args.minOccurrences);
  const counts = threshold ? state.occurrences ??= {} : undefined;

  // Advance the count and the source offset together. A full output buffer
  // leaves the threshold-crossing row untouched for the next batch.
  async function collect(entry: Match, truncated: boolean) {
    if (counts && (truncated || !entry.cells.length ||
        entry.cells.some(cell => cell == null || !cell.trim() || cell.includes('[已隐藏]')))) {
      state.skipped++;
      warn(state, 'unreadable_group_values');
      return;
    }
    const key = counts && await hash(entry.cells);
    const count = counts && key ? (counts[key] ?? 0) + 1 : 0;
    if (!counts || count === threshold) {
      const length = bytes(entry) + 1;
      if (length > 6000) return 'project_fewer_columns';
      if (size + length > 6200) return 'result_limit';
      state.buffer.push(entry);
      state.matched++;
      size += length;
    }
    if (counts && key) counts[key] = count;
  }

  async function consume(table: TableObservation) {
    if (scroll || table.coverage?.wholeTable) trackRange(state, table);
    const first = table.coverage?.indexed ? table.coverage.headers + 1 : state.domRange?.first;
    if (table.truncated) warn(state, 'truncated');
    if (table.coverage?.missingColumns) warn(state, 'missing_columns');
    for (; state.offset < table.rows.length; state.offset++) {
      check();
      const row = table.rows[state.offset]!;
      const id = args.keyColumn ? row.cells[Number(args.keyColumn) - 1] : null;
      const hasId = id && !id.includes('[已隐藏]') && !table.truncated;
      const key = await hash(hasId ? ['key', id] : ['row', state.pages.length, row.index]);
      const value = await hash(row.cells);
      const prior = state.seen[key];
      if (prior === value) {
        if (!scroll || row.index > state.lastIndex) warn(state, 'duplicate_key');
        state.duplicates++;
        continue;
      }
      if (state.scanned >= 10_000) return 'row_limit';
      const matched = matches(row.cells);
      if (prior && counts) {
        // A changed version of the same physical row is not a new occurrence.
        state.skipped++;
      } else if (matched) {
        const stop = await collect({ page: state.lastPage ?? state.pages.length,
          index: row.index, cells: columns.map(i => row.cells[i]!) }, table.truncated);
        if (stop) return stop;
      } else if (matched === undefined) {
        state.skipped++;
        warn(state, 'unreadable_filter_values');
      }
      if (prior) {
        state.conflicts++;
        warn(state, hasId ? 'key_conflict' : 'reused_row_index');
      }
      if (args.keyColumn && !hasId) warn(state, 'missing_key');
      if (first && row.index > (state.lastIndex ? state.lastIndex + 1 : first)) warn(state, 'row_gap');
      state.lastIndex = Math.max(state.lastIndex, row.index);
      state.seen[key] = value;
      state.scanned++;
    }
  }

  return { consume, columns: output };
}
