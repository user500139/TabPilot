// TAB_PILOT_REPLAY="$journal" node_modules/.bin/vitest run tests/session-replay.test.ts
// TAB_PILOT_TAIL_REPLAY="$journal" selects the two interrupted tail scrolls.
// Optionally set TAB_PILOT_REPLAY_RUN to select a run within the journal.
// Never write a fixture, issue a browser action, or pass the journal to a
// reporter. Only derived decisions cross the replay boundary, even on error.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { scanList, type ScanData } from '../extension/agent/list-scan';
import { adjacent, compatibleResize, hash, listSource, sameSource, type ListWindow } from '../extension/agent/list-source';
import { forgetQuery, rememberQuery } from '../extension/agent/list-query';
import { consumedPage } from '../extension/agent/list-rows';
import type { PreparedCall, ToolResult } from '../extension/agent/page-observations';
import { TurnRecovery } from '../extension/agent/recovery';
import type { PageObservation } from '../extension/browser/page';
import { numberedNext, recognizePagination } from '../extension/browser/pagination';
import { pageSizeKey } from '../extension/browser/page-number';

type Step = {
  call: PreparedCall;
  result: ToolResult & { page?: PageObservation; retryBlocked?: boolean };
  failed: boolean;
  followedByAnswer?: boolean;
};

function loadRuns(file: string, selected?: string) {
  const calls = new Map<string, PreparedCall>();
  const runs = new Map<string, Step[]>();
  let previous: Step | undefined;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line).message;
    if (!m) continue;
    if (previous && m.role === 'assistant' && m.stopReason === 'stop' &&
        m.content.some((part: { type: string; text: string }) =>
          part.type === 'text' && part.text.trim())) previous.followedByAnswer = true;
    previous = undefined;
    if (m?.role === 'assistant') {
      for (const part of m.content) {
        if (part.type !== 'toolCall') continue;
        const { name, id } = part;
        const args = ['dom_scan', 'dom_click', 'dom_scroll'].includes(name) ? part.arguments : {};
        calls.set(id, { type: 'tool', id, name, args, notices: [], revision: 0, round: 0 });
      }
    }
    if (m?.role !== 'toolResult') continue;
    const runId = m.details?.runId;
    if (!runId || (selected && runId !== selected)) continue;
    const call = calls.get(m.toolCallId);
    if (!call || call.name !== m.toolName) continue;
    const steps = runs.get(runId) ?? [];
    call.round = steps.length + 1;
    const text = m.content[0]?.text;
    const result = text?.startsWith('{') ? JSON.parse(text) : {};
    previous = { call, result, failed: m.isError };
    steps.push(previous);
    runs.set(runId, steps);
  }
  return [...runs.values()].reverse();
}

// A scan stores its projected rows but not the private post-tool observation.
// Use the prior bottom-of-page snapshot only if page, tail and cells agree.
function matchesTail(window: ListWindow, scan: ScanData) {
  const { number, table } = window;
  const columns = scan.columns.map(label => label === undefined ? -1 : table.columns.indexOf(label));
  return !!number && number === scan.coverage.lastPage &&
    table.rows.at(-1)?.index === scan.coverage.throughRow && scan.rows.length > 0 &&
    columns.every(col => col >= 0 && table.columns.lastIndexOf(table.columns[col]!) === col) &&
    scan.rows.every(row => row.page === number && table.rows.some(observed => row.index === observed.index &&
      columns.every((col, i) => observed.cells[col] === row.cells[i])));
}

async function replay(steps: Step[]) {
  const pause = steps.findLastIndex(s => s.call.name === 'report_partial_result' && !s.failed);
  const end = steps[pause - 1];
  if (end?.call.name !== 'dom_scan' || end.failed) return;
  const scan = end.result.data as ScanData;
  if (scan.reason !== 'scroll_end' || scan.recovery !== 'next_page' || !scan.cursor) return;

  const prior = steps.slice(0, pause - 1);
  const rejected = prior.findLastIndex(s => s.failed && s.call.name === 'dom_scan' && s.call.args.mode === 'both');
  if (rejected < 0) return;
  const request = prior[rejected]!;
  const { nextRef, source } = request.call.args;
  if (typeof nextRef !== 'string' || !nextRef) return;
  const initial = prior.slice(0, rejected).findLast(s => s.result.page)?.result.page;
  const fallback = prior.findIndex((s, i) => i > rejected && !s.failed &&
    s.call.name === 'dom_click' && s.call.args.ref === nextRef);
  const click = prior[fallback];
  const before = prior.slice(0, fallback).findLast(s => s.result.page)?.result.page;
  const after = click?.result.page;
  if (!initial || !before || !after || !click || end.call.args.source !== source) return;
  const { read } = listSource(initial, end.call.args);
  const [anchor, from, to] = await Promise.all([read(initial), read(before), read(after)]);
  if (!anchor || !from || !to?.area || to.area.top !== to.area.max || !matchesTail(to, scan)) return;
  const verified = anchor.identity === from.identity && anchor.position === from.position && adjacent(from, to) &&
    click.result.progress?.outcome === 'navigated';

  // Old journals have no DOM node. Only the control whose recorded click
  // actually advanced this same list can stand in for the live DOM guard.
  const rejectedTarget = structuredClone(initial);
  recognizePagination(rejectedTarget, () => undefined);
  const candidate = numberedNext(initial);
  const [proposed, confirmed] = [initial, before].map(p => {
    const copy = structuredClone(p);
    recognizePagination(copy, c => verified && c.ref === nextRef ? { disabled: c.disabled } : undefined);
    return copy;
  });
  const usable = await listSource(proposed!, request.call.args).start(confirmed!);

  // Replay recovery on the unmodified controls, including the absence of pager
  // metadata in the original scan. A valid suggestion should be offered once.
  const policy = new TurnRecovery();
  policy.failed(request.call, undefined, !!request.result.retryBlocked);
  let observed = initial;
  for (const check of prior.slice(rejected + 1, fallback)) {
    if (check.call.name !== 'dom_observe' || !check.result.page) return;
    await policy.observed(check.call, check.result, observed, check.result.page);
    observed = check.result.page;
  }
  await policy.observed(click.call, click.result, before, after);
  let cursor = request.call.args.cursor;
  for (const batch of steps.slice(fallback + 1, pause)) {
    if (batch.call.name !== 'dom_scan' || batch.failed) return;
    if (!cursor || (batch.call.args.cursor !== cursor && batch.call.args.cursor !== 'latest')) return;
    await policy.observed(batch.call, batch.result, undefined, batch === end ? after : undefined);
    cursor = (batch.result.data as ScanData).cursor;
  }
  const tools = ['dom_scan', 'dom_click', 'dom_observe'];
  const reconsider = policy.reconsider(tools);
  return {
    historicalRejection: initial.controls.some(c => c.ref === nextRef && !c.pager) && !scan.nextRef,
    verified,
    identified: candidate?.control.ref === nextRef && candidate.page === anchor.number,
    guarded: !rejectedTarget.controls.some(c => c.ref === nextRef && c.pager),
    batchAccepted: usable.next?.ref === nextRef && !usable.next.disabled && !usable.next.blocked,
    reconsidered: !!reconsider?.includes('dom_observe'),
    bounded: !policy.reconsider(tools),
  };
}

async function decisions(file: string) {
  try {
    for (const steps of loadRuns(file, process.env.TAB_PILOT_REPLAY_RUN)) {
      const result = await replay(steps);
      if (result) return result;
    }
  } catch {
    throw new Error('Offline replay could not read or evaluate the selected journal.');
  }
  throw new Error('No paused pagination turn with matching page and scan evidence.');
}

const file = process.env.TAB_PILOT_REPLAY;
it.skipIf(!file)('replays a rejected pager, verified fallback and premature pause offline', async () => {
  expect(await decisions(file!)).toEqual({
    historicalRejection: true, verified: true, identified: true, guarded: true,
    batchAccepted: true, reconsidered: true, bounded: true,
  });
});

// Older journals have no explicit scope. Exercise the full-list contract
// on the original start observation, then replay the historical stop path.
async function replayAnswer(steps: Step[]) {
  const end = steps.at(-1);
  if (!end?.followedByAnswer || end.call.name !== 'dom_scan' || end.failed) return;
  const scan = end.result.data as ScanData;
  if (!scan.nextRef || scan.recovery !== 'next_page' || !scan.issues.includes('started_after_first_page')) return;
  const start = steps.findLastIndex(s => s.call.name === 'dom_scan' && !s.call.args.cursor);
  if (start < 1) return;
  const first = steps[start]!;
  const observations = steps.slice(0, start).flatMap(s => s.result.page ? [s.result.page] : []);
  const top = observations.at(-1);
  if (!top) return;
  const args = { ...first.call.args, scope: 'list' };
  const source = listSource(top, args);
  const snapshots = await Promise.all(observations.map(page => source.read(page)));
  // The last rendered rows and pager were already visible before the
  // scrollbar reached its limit. Verify their identity, not a pixel offset.
  const tail = snapshots.find(w => w?.area && w.area.target === scan.scrollTarget && matchesTail(w, scan));
  if (!tail || !tail.next?.pager || tail.next.ref !== scan.nextRef) return;
  const unexpected = async () => { throw Error('Unexpected side effect'); };
  const browser = { target: { tabId: 1, origin: top.origin, marker: 'offline', documentId: 'offline' },
    read: async () => top, prepare: unexpected, execute: unexpected };
  const storage = { remove: async () => {}, get: unexpected, set: unexpected };
  const preflight = await scanList(browser, top, args, 'offline', () => {}, storage);
  const policy = new TurnRecovery();
  let cursor = '', rows = 0;
  for (const step of steps.slice(start)) {
    if (step.call.name !== 'dom_scan' || step.failed || step.call.args.cursor !== cursor) return;
    const data = step.result.data as ScanData;
    rows += data.progress.rows;
    if (data.coverage.scanned !== rows || data.coverage.lastPage !== tail.number) return;
    await policy.observed(step.call, step.result, undefined, step === end ? tail.page : undefined);
    cursor = data.cursor!;
  }
  const review = policy.review();
  policy.acknowledgeReview();
  return {
    batches: steps.length - start, rows, page: tail.number,
    preventedMidListStart: preflight.data.recovery === 'restart' && !preflight.data.steps && !preflight.data.rows.length,
    challengedAnswer: !!review?.hint.includes('第 1 页') && !!policy.incomplete,
    bounded: !policy.review() && !policy.reconsider(['dom_observe', 'dom_click', 'dom_scan']),
  };
}

async function answerDecisions(file: string) {
  try {
    for (const steps of loadRuns(file)) {
      const result = await replayAnswer(steps);
      if (result) return result;
    }
  } catch {
    throw new Error('Offline answer replay could not evaluate the selected journal.');
  }
  throw new Error('No matching text answer with an incomplete scan and verified pager.');
}

const answerFile = process.env.TAB_PILOT_REPLAY_ANSWER;
it.skipIf(!answerFile)('checks a mid-list start and a premature ordinary answer offline', async () => {
  expect(await answerDecisions(answerFile!)).toEqual({
    batches: 5, rows: 212, page: 2, preventedMidListStart: true, challengedAnswer: true, bounded: true,
  });
});

// A grouped receipt records each threshold crossing once. It does not
// include the private table or counts for groups still below the threshold.
async function recordedChain(batches: Step[]) {
  const hits = new Set<string>(), ids = new Set<string>();
  const last = batches.at(-1)!.result.data as ScanData;
  let scanned = 0, cursor = '';
  for (const { call, result, failed } of batches) {
    const batch = result.data as ScanData;
    if (call.name !== 'dom_scan' || failed || call.args.cursor !== cursor || !batch.cursor ||
        batch.scope !== 'list' || !batch.listId || batch.listId !== last.listId ||
        !batch.batchId || ids.has(batch.batchId) || batch.complete || batch.issues.length ||
        batch.coverage.delivered !== hits.size || batch.coverage.firstPage !== 1) throw Error();
    cursor = batch.cursor;
    ids.add(batch.batchId);
    scanned += batch.progress.rows;
    for (const row of batch.rows) {
      if (row.cells.length !== 1 || !row.cells[0]) throw Error();
      const key = await hash(row.cells);
      if (hits.has(key)) throw Error();
      hits.add(key);
    }
    if (batch.coverage.scanned !== scanned || batch.coverage.matched !== hits.size) throw Error();
  }
  if (last.reason !== 'wait_timeout' || last.recovery !== 'verify') throw Error();
  return { last, hits, cursor };
}

// Rebuild the recoverable part of a legacy pending-scroll checkpoint from
// public receipts and the first observation after timeout. There is no record
// of the scroll's starting pixel, so test recovery after the actual adjacent
// click. Only replay the logged upward scrolls, never issue another click.
async function replayTail(steps: Step[], start: number, timeout: number, click: number, top: number) {
  const batches = steps.slice(start - 1, timeout);
  const { last, hits, cursor } = await recordedChain(batches);
  const args = batches[0]!.call.args;
  if (args.source !== 1 || args.keyColumn !== 0 || args.minOccurrences !== 3 || args.mode !== 'scroll') throw Error();
  const initial = steps[start - 2]!.result.page!;
  const tail = steps[timeout]!.result.page!;
  const clicked = steps[click - 1]!;
  const landed = clicked.result.page!;
  const scrolls = steps.slice(click, top);
  const { read, area } = listSource(initial, args);
  const [first, from, to] = await Promise.all([read(initial), read(tail), read(landed)]);
  const c = last.coverage;
  if (!first || first.goal !== last.listId || !from?.next || !to || !area || !from.area || from.area.top !== from.area.max ||
      !sameSource(first, from) || first.route !== from.route || !adjacent(from, to) ||
      c.lastPage !== from.number || c.pages !== from.number || c.throughRow !== from.table.coverage?.domRange?.last ||
      clicked.failed || clicked.call.name !== 'dom_click' || clicked.call.args.ref !== from.next.ref ||
      from.next.disabled || from.next.blocked || clicked.result.progress?.outcome !== 'navigated') throw Error();

  // The page count is known, but only the last content digest is recoverable.
  // keyColumn=0 scopes row deduplication to physical positions within each page.
  const pages = new Array<string>(c.pages);
  pages[c.pages - 1] = from.content;
  const checkpoint = {
    cursor, identity: first.identity, goal: first.goal, filters: { ...first.filters, ...from.filters },
    area, pager: { role: from.next.role, label: from.next.label }, firstPage: c.firstPage, lastPage: c.lastPage,
    position: from.position, content: from.content, route: from.route, top: from.area.top, pages,
    pending: 'scroll', boundary: false, reset: false, warnings: [], buffer: [], seen: {},
    scanned: c.scanned, matched: c.matched, duplicates: c.duplicates, skipped: c.skipped, conflicts: c.conflicts,
    domRange: from.table.coverage.domRange, lastIndex: c.throughRow, offset: from.table.rows.length,
    occurrences: Object.fromEntries([...hits].map(key => [key, args.minOccurrences as number])),
  };
  if (!consumedPage(checkpoint, from.table)) throw Error();

  let current = landed, moved = 0, scope = '';
  const checkpoints: (typeof checkpoint)[] = [];
  const browser = {
    target: { tabId: 1, origin: landed.origin, marker: 'offline', documentId: 'offline' },
    read: async () => current, prepare: async () => ({ clickTarget: undefined, permission: undefined }),
    execute: async (name: string, input: Record<string, unknown>) => {
      const recorded = scrolls[moved++];
      const next = recorded?.result.page;
      const action = recorded?.result.data as { action?: { moved?: number } };
      if (name !== 'dom_scroll' || !next || recorded?.failed || recorded?.call.name !== name ||
          input.target !== recorded.call.args.target || input.axis !== 'y' || recorded.call.args.axis !== 'y' ||
          Number(input.delta) >= 0 || Math.max(-current.scrollY!, Number(input.delta)) !== action.action?.moved ||
          next.scrollY !== current.scrollY! + action.action.moved) throw Error();
      current = next;
      return { result: { summary: '' }, after: { observation: current, status: 'observed' as const, evidence: [] }, followed: false };
    },
  };
  const storage = {
    get: async <T,>(key?: unknown) => {
      if (typeof key !== 'string') throw Error();
      scope = JSON.stringify([key, landed.origin, checkpoint.identity]);
      const query = rememberQuery(args, from.table.columns, scope);
      return { [key]: structuredClone({ ...checkpoint, query }) } as T;
    },
    set: async (state: object) => { checkpoints.push(structuredClone(Object.values(state)[0])); },
    remove: async () => { throw Error(); },
  };
  try {
    const request = { ...batches.at(-1)!.call.args, cursor, limit: scrolls.length };
    const run = () => scanList(browser, landed, request, 'offline', () => {}, storage);
    // A missing final row must prevent adoption of the adjacent page.
    checkpoint.lastIndex--;
    const denied = await run();
    if (denied.data.reason !== 'page_changed' || denied.data.progress.rows || moved || checkpoints.length) throw Error();
    checkpoint.lastIndex++;
    const { data } = await run();
    const saved = checkpoints.at(-1);
    const end = await read(current);
    if (moved !== scrolls.length || end?.area?.top !== 0 || data.reason !== 'batch_limit' ||
        data.recovery !== 'continue' || !data.cursor || data.cursor === cursor || data.complete ||
        data.issues.length || data.coverage.lastPage !== to.number || data.progress.pages !== 1 ||
        data.progress.rows !== end.table.rows.length || data.coverage.scanned !== c.scanned + data.progress.rows ||
        data.coverage.delivered !== hits.size || data.coverage.matched < hits.size ||
        !saved || saved.cursor !== data.cursor || [...hits].some(h => (saved.occurrences[h] ?? 0) < 3)) throw Error();
    return { hits, counts: [from.number, to.number, data.progress.rows, moved] };
  } finally { forgetQuery(scope); }
}

async function tailDecisions(file: string) {
  try {
    const reason = (s?: Step) => (s?.result.data as ScanData | undefined)?.reason;
    const steps = loadRuns(file).find(run => reason(run[6]) === 'wait_timeout' && reason(run[30]) === 'wait_timeout');
    if (!steps || reason(steps[8]) !== 'unchanged_rows' || reason(steps[11]) !== 'page_changed' ||
        reason(steps[36]) !== 'start_required') throw Error();
    const small = await replayTail(steps, 2, 7, 10, 11);
    const large = await replayTail(steps, 21, 31, 33, 36);
    // Legacy observations predate pageSize. Check both the untouched views
    // and a separate projection backed by the actual picker and selected item.
    const picker = steps[12]!.result.page!.controls.find(c => c.ref === steps[13]!.call.args.ref);
    const option = steps[13]!.result.page!.controls.find(c => c.ref === steps[14]!.call.args.ref);
    if (!/^10\s*条\s*\/\s*页$/.test(picker?.value ?? '') || !/^100\s*条\s*\/\s*页$/.test(option?.label ?? '') ||
        steps[14]!.result.progress?.outcome !== 'navigated') throw Error();
    const before = steps[0]!.result.page!, after = steps[19]!.result.page!;
    const project = (p: PageObservation, value: number) => {
      const queryKey = pageSizeKey(p.url, value);
      if (!queryKey || !p.pagination || p.pagination.pageSize) throw Error();
      return { ...p, pagination: { ...p.pagination, pageSize: { value, queryKey } } };
    };
    return {
      small: small.counts, large: large.counts,
      retained: small.hits.size > 0 && large.hits.size > small.hits.size &&
        [...small.hits].every(h => large.hits.has(h)),
      legacy: await compatibleResize(before, after, 1),
      verifiedResize: await compatibleResize(project(before, 10), project(after, 100), 1),
    };
  } catch {
    throw Error('Unable to verify the recorded tail transitions offline.');
  }
}

const tailFile = process.env.TAB_PILOT_TAIL_REPLAY;
it.skipIf(!tailFile)('resumes two historical tail timeouts without losing delivered groups or repeating clicks', async () => {
  expect(await tailDecisions(tailFile!)).toEqual({
    // Previous page, next page, newly visible rows, rewind steps.
    small: [74, 75, 13, 1], large: [24, 25, 13, 3],
    retained: true, legacy: false, verifiedResize: true,
  });
});
