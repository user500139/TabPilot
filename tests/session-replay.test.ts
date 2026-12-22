// TAB_PILOT_REPLAY="$journal" node_modules/.bin/vitest run tests/session-replay.test.ts
// Optionally set TAB_PILOT_REPLAY_RUN to select a run within the journal.
// Never write a fixture, issue a browser action, or pass the journal to a
// reporter. Only derived decisions cross the replay boundary, even on error.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { scanList, type ScanData } from '../extension/agent/list-scan';
import { adjacent, listSource, type ListWindow } from '../extension/agent/list-source';
import type { PreparedCall, ToolResult } from '../extension/agent/page-observations';
import { TurnRecovery } from '../extension/agent/recovery';
import type { PageObservation } from '../extension/browser/page';
import { numberedNext, recognizePagination } from '../extension/browser/pagination';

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
        m.content.some(part => part.type === 'text' && part.text.trim())) previous.followedByAnswer = true;
    previous = undefined;
    if (m?.role === 'assistant') {
      for (const part of m.content) {
        if (part.type !== 'toolCall') continue;
        const { name, id } = part;
        const args = ['dom_scan', 'dom_click'].includes(name) ? part.arguments : {};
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
  const browser = { target: { tabId: 1 }, read: async () => top, prepare: unexpected, execute: unexpected };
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
