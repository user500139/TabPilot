// Optional, entirely local replay. Only counts reach Vitest, including on failure.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { scanList, type ScanData } from '../extension/agent/list-scan';

type Row = { page: number; index: number; cells: [string, string, string] };
type Scope = 'list' | 'single_page';

// Ignore abandoned attempts and unsuccessful tool calls. A later successful
// batch must acknowledge the previous cursor and its exact cumulative total.
function loadRows(file: string) {
  const cursors = new Map<string, string>();
  const chain: { cursor: string; data: ScanData }[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line).message;
    if (m?.role === 'assistant') {
      for (const part of m.content)
        if (part.type === 'toolCall' && part.name === 'dom_scan') cursors.set(part.id, part.arguments.cursor);
    }
    if (m?.role !== 'toolResult' || m.toolName !== 'dom_scan' || m.isError) continue;
    const cursor = cursors.get(m.toolCallId);
    if (cursor === undefined) throw Error();
    if (!cursor) chain.length = 0;
    chain.push({ cursor, data: JSON.parse(m.content[0].text).data });
  }
  const rows: Row[] = [];
  let previous: string | undefined = '';
  for (const { cursor, data } of chain) {
    if (cursor !== previous || data.coverage.scanned !== rows.length + data.rows.length) throw Error();
    for (const row of data.rows) {
      if (row.cells.length !== 3 || row.cells.some(c => typeof c !== 'string' || !c)) throw Error();
      rows.push(row as Row);
    }
    previous = data.cursor;
  }
  if (chain.at(-1)?.data.reason !== 'scroll_end') throw Error();
  return rows;
}

// Derive the common non-detail value from the data. Independently locate
// the exact row where each group should first cross the threshold.
function reference(rows: Row[]) {
  const groups = Map.groupBy(rows, row => row.cells[0]);
  const [mode, second] = [...Map.groupBy(rows, row => row.cells[2])].sort((a, b) => b[1].length - a[1].length);
  if (!mode || mode[1].length === second?.[1].length) throw Error();
  const value = mode[0];
  const expected = new Map<string, Row>();
  for (const [key, group] of groups) {
    const details = group.filter(row => row.cells[2] !== value);
    if (details.length !== group.length - 1) throw Error();
    if (details[2]) expected.set(key, details[2]);
  }
  return { value, groups: groups.size, expected };
}

// Repartition the recorded rows so that a qualifying group straddles
// checkpoints. The journal ends before the end of the list, so a page
// boundary permits only a transition backed by another recorded page.
function windows(rows: Row[]) {
  const size = 33, origin = 'https://replay.invalid';
  return [...Map.groupBy(rows, row => row.page)].flatMap(([page, items]) => {
    const count = Math.ceil(items.length / size);
    return Array.from({ length: count }, (_, i) => ({
      origin, url: origin + '/list?page=' + page, controls: [],
      scrollAreas: [{ target: 'document', label: 'Page', top: i * 75, max: (count - 1) * 75, rect: { h: 100 } }],
      tables: [{ columns: ['A', 'B', 'C'], verticalTarget: 'document', truncated: false,
        rows: items.slice(i * size, (i + 1) * size) }],
    }));
  });
}

async function replay(file: string, scope: Scope) {
  try {
    const rows = loadRows(file);
    const { value, groups, expected } = reference(rows);
    const frames = windows(rows);
    let at = 0, saved = {}, cursor = '', returned = 0;
    const storage = {
      get: async () => structuredClone(saved),
      set: async state => { saved = structuredClone(state); },
      remove: async () => { saved = {}; },
    };
    const browser = {
      target: { tabId: 1 }, read: async () => frames[at], prepare: async () => ({}),
      execute: async () => ({ result: {}, after: { observation: frames[++at] } }),
    };
    const totals: number[] = [];
    for (let batch = 0; batch < frames.length; batch++) {
      const { data } = await scanList(browser, frames[at], {
        scope, source: 1, mode: 'scroll', scrollTarget: 'document', nextRef: '', limit: 1, cursor,
        columns: ['1'], keyColumn: 0, minOccurrences: 3, filterColumn: 3, operator: 'not_equals', value, waitForText: [],
      }, 'offline', () => {}, storage);
      for (const row of data.rows) {
        const key = row.cells[0]!;
        const hit = expected.get(key);
        if (row.cells.length !== 1 || !hit || hit.page !== row.page || hit.index !== row.index) throw Error();
        expected.delete(key);
        returned++;
      }
      const { scanned, matched, skipped, conflicts } = data.coverage;
      if (matched !== returned || skipped || conflicts) throw Error();
      if (data.reason === 'scroll_end') {
        totals.push(scanned);
        if (at === frames.length - 1 && !expected.size) return { groups, totals, matched };
        if (data.recovery !== 'next_page') throw Error();
        at++;
      } else if (data.reason !== 'batch_limit') throw Error();
      if (!data.cursor) throw Error();
      cursor = data.cursor;
    }
  } catch {
    // A parse or validation error may contain fragments of a private record.
    throw Error('Unable to verify offline group counts.');
  }
  throw Error('Offline scan did not reach the last recorded window.');
}

for (const [scope, file, counts] of [
  ['list', process.env.TAB_PILOT_REPLAY, { groups: 200, totals: [250, 462], matched: 1 }],
  ['single_page', process.env.TAB_PILOT_REPLAY_ANSWER, { groups: 100, totals: [212], matched: 0 }],
] as const) {
  it.skipIf(!file)('replays grouped rows offline for ' + scope, async () => {
    expect(await replay(file!, scope)).toEqual(counts);
  });
}
