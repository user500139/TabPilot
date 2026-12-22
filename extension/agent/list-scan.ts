import type { PageObservation } from '../browser/page';
import type { Args } from '../browser/tools';
import type { BrowserSession } from './browser-session';
import { rowBatch, verifiedRows, warn, type RowState } from './list-rows';
import { fits, hash, listSource, sameSource, type Area, type Filters, type ListWindow, type Pager } from './list-source';

type Session = Pick<BrowserSession, 'read' | 'prepare' | 'execute' | 'target'>;
type Storage = Pick<chrome.storage.StorageArea, 'set' | 'get' | 'remove'>;
type Operation = 'next' | 'scroll' | 'reset';
type Recovery = 'continue' | 'next_page' | 'restore' | 'verify' | 'restart';

interface Checkpoint extends RowState {
  cursor: string;
  identity: string;
  filters: Filters;
  pager?: Pager;
  area?: Area;
  firstPage?: number;
  position: string;
  content: string;
  route: string;
  top: number;
  boundary: boolean;
  reset: boolean;
  pending?: Operation;
}

function location(window: ListWindow) {
  const { position, content, route, area } = window;
  return { position, content, route, top: area?.top ?? 0 };
}

function begin(start: ListWindow): Checkpoint {
  return {
    cursor: crypto.randomUUID(), identity: start.identity, filters: start.filters,
    ...location(start), boundary: false, reset: false, offset: 0,
    firstPage: start.number, lastPage: start.number, pages: [start.content],
    seen: {}, scanned: 0, matched: 0, duplicates: 0, conflicts: 0, skipped: 0, lastIndex: 0,
    warnings: [], buffer: [],
  };
}

// Accept a transition only after checking all its evidence. In particular, a
// click without a receipt may be verified from a later observation, never replayed.
function advance(state: Checkpoint, to: ListWindow, action: Operation, restoring: boolean) {
  if (!sameSource(state, to)) return 'source_or_filters_changed';
  if (state.route !== to.route) return restoring ? 'checkpoint_mismatch' : 'source_or_filters_changed';

  if (action === 'next') {
    if (restoring && (!state.route || !state.lastPage || !to.number)) return 'checkpoint_mismatch';
    if (state.lastPage && to.number && state.lastPage + 1 !== to.number) return 'page_gap';
    if (to.content === state.content || state.pages.includes(to.content)) return 'repeated_page';
    if (!state.lastPage || !to.number) warn(state, 'unknown_page_numbers');
    // A new page may keep the old scroll position. Never consume its tail
    // until the top has been restored, even if that requires another batch.
    state.reset = !!to.area && to.area.top > 0;
    state.pages.push(to.content);
    state.lastIndex = 0;
    delete state.domRange;
    state.lastPage = to.number;
  } else {
    if (state.lastPage && to.number && state.lastPage !== to.number) return 'page_changed';
    if (!to.area || (action === 'reset' ? to.area.top >= state.top : to.area.top <= state.top))
      return 'scroll_stalled';
    if (action === 'scroll' && to.content === state.content) return 'unchanged_rows';
    if (action === 'reset' && to.area.top === 0) {
      if (state.pages.slice(0, -1).includes(to.content)) return 'repeated_page';
      state.pages[state.pages.length - 1] = to.content;
      state.reset = false;
    }
    if (to.number && !state.lastPage) {
      state.lastPage = to.number;
      if (state.pages.length === 1) state.firstPage = to.number;
    }
  }
  Object.assign(state.filters, to.filters);
  Object.assign(state, location(to));
  state.boundary = false;
  state.offset = 0;
  delete state.pending;
}

function restore(state: Checkpoint, current: ListWindow) {
  if (state.pending) return advance(state, current, state.pending, true);
  if (state.position === current.position) return;
  // A separate, ordinary click can take over from a failed or unavailable
  // pager only after all rows in the old window have been acknowledged.
  if (state.boundary) return advance(state, current, 'next', true);
  return 'checkpoint_mismatch';
}

function recovery(state: Checkpoint, reason: string): Recovery | undefined {
  if (state.pending) return 'verify';
  if (reason === 'start_required') return 'restart';
  if (reason === 'batch_limit' || reason === 'result_limit') return 'continue';
  if (reason === 'source_changed' || reason === 'area_changed') return 'restore';
  if (state.boundary) return 'next_page';
}

function finishPage(state: Checkpoint, window: ListWindow, source: ReturnType<typeof listSource>) {
  const { table, next } = window;
  const { paginate, scroll, singlePage } = source;
  if (table.coverage?.scope === 'window') {
    if (!scroll && table.coverage.renderedRows > table.rows.length) return 'need_scroll';
    if (!scroll || !verifiedRows(state, table)) warn(state, 'unverified_window');
  }
  if (table.rowCount && state.lastIndex < table.rowCount) warn(state, 'missing_tail');
  if (table.rowCount && state.lastIndex > table.rowCount) warn(state, 'row_count_changed');
  if (!singlePage && !next && window.page.controls.some(c => c.pager)) return 'ambiguous_pager';
  if (!singlePage && state.firstPage && state.firstPage > 1) warn(state, 'started_after_first_page');
  if (!singlePage && (paginate || next) && !state.firstPage) warn(state, 'unknown_page_numbers');
  if (paginate && !window.route) warn(state, 'unverified_route');
  if (!scroll && !paginate) {
    if (!singlePage && next && !next.disabled) return next.blocked ? 'pager_blocked' : 'need_paging';
    if (!singlePage && state.lastPage && !next) return 'pager_missing';
    return 'current_window';
  }
  state.boundary = !singlePage && !next?.disabled && !!(paginate || next || state.lastPage);
  if (!paginate) return 'scroll_end';
  if (!next) return 'pager_missing';
  if (next.disabled) return 'last_page';
  if (next.blocked) return 'pager_blocked';
}

// A batch is one journaled write. Every scroll or click still uses the live
// action preflight. A possible submission stops the batch before dispatch.
async function move(
  browser: Session, current: ListWindow, action: Operation, check: () => void, beforeDispatch: () => Promise<void>,
) {
  const name = action === 'next' ? 'dom_click' : 'dom_scroll';
  const args = action === 'next'
    ? { ref: current.next!.ref, externalEffect: false, confirmBeforeAction: false, waitForText: [] }
    : { target: current.area!.target, axis: 'y', waitForText: [],
        delta: action === 'reset' ? -Math.min(4000, Math.ceil(current.area!.top))
          : Math.max(1, Math.min(4000, Math.floor(current.area!.rect.h * 0.75))) };
  check();
  const prepared = await browser.prepare(name, args, current.page, true);
  if (prepared.permission) return;
  check();
  await beforeDispatch();
  check();
  const result = await browser.execute(name, args, undefined, prepared.clickTarget?.ref, current.page, []);
  if (result.followed || !result.after || result.result.receipt?.delivery === 'different') return;
  return result.after.observation;
}

export async function scanList(
  browser: Session, initial: PageObservation, args: Args, conversation: string, check: () => void,
  storage: Storage = chrome.storage.session,
) {
  const deadline = Date.now() + 20_000;
  const tab = browser.target?.tabId;
  const key = 'list-scan-' + await hash([conversation, tab]);
  const saved = args.cursor ? (await storage.get(key))[key] as Checkpoint | undefined : undefined;
  const source = listSource(initial, args, saved);
  const { scroll } = source;
  let current = await source.start(await browser.read());
  if (browser.target?.tabId !== tab || args.cursor && (!saved ||
      (args.cursor !== 'latest' && saved.cursor !== args.cursor) || saved.identity !== current.identity))
    throw new Error('扫描断点已失效或列表、筛选条件已变化，请核对后重新开始');

  const state = saved ?? begin(current);
  const batch = rowBatch(state, current.table, args, scroll, check);
  const scannedBefore = state.scanned;
  const pagesBefore = state.pages.length;
  const mismatch = restore(state, current);
  if (!mismatch) {
    state.pager = source.pager;
    state.area = source.area;
  }
  if (!saved) {
    if (scroll && state.top > 0) {
      if (args.scope === 'sample') warn(state, 'started_after_top');
      else state.reset = true;
    }
    if (!args.source) warn(state, 'link_rows_only');
  }

  let steps = 0;
  async function step(action: Operation) {
    const fresh = await source.read(await browser.read());
    if (!fresh || fresh.identity !== state.identity || fresh.position !== state.position ||
        browser.target?.tabId !== tab || fresh.next?.ref !== current.next?.ref || fresh.area?.target !== current.area?.target)
      return 'source_changed';
    const after = await move(browser, fresh, action, check, async () => {
      state.pending = action;
      await storage.set({ [key]: state });
    });
    if (!after) return 'action_not_verified';
    steps++;
    const until = Date.now() + 4000;
    let previous: string | undefined;
    let page = after;
    for (;;) {
      check();
      const candidate = await source.read(page);
      if (browser.target?.tabId !== tab) return 'source_changed';
      if (candidate && previous === candidate.position &&
          (action === 'reset' ? candidate.area?.top !== state.top : candidate.content !== state.content)) {
        const failure = advance(state, candidate, action, false);
        if (!failure) current = candidate;
        return failure;
      }
      if (Date.now() >= until) return 'wait_timeout';
      previous = candidate?.position;
      await new Promise(resolve => setTimeout(resolve, 100));
      check();
      page = await browser.read();
    }
  }

  async function run(): Promise<string> {
    for (;;) {
      check();
      const { table, area } = current;
      // The pager may only become visible on the last scroll. A suffix
      // cannot become a full-list scan by continuing in the same direction.
      if (args.scope === 'list' && state.firstPage && state.firstPage > 1) {
        warn(state, 'started_after_first_page');
        return 'start_required';
      }
      const wrongArea = !area || (table.verticalTarget && table.verticalTarget !== area.target);
      if (scroll && wrongArea && (state.reset || !fits(current)))
        return 'area_changed';
      if (!state.reset) {
        const stop = await batch.consume(table);
        if (stop) return stop;
      }
      const down = scroll && !!area && area.top + 0.5 < area.max;
      if (!down && !state.reset) {
        const stop = finishPage(state, current, source);
        if (stop) return stop;
      }
      if (steps >= Number(args.limit) || Date.now() >= deadline) return 'batch_limit';
      const failure = await step(state.reset ? 'reset' : down ? 'scroll' : 'next');
      if (failure) return failure;
    }
  }

  const reason = mismatch ?? await run();
  const resume: Recovery | undefined = mismatch ? (state.pending ? 'verify' : 'restore') : recovery(state, reason);
  const complete = !resume && !state.warnings.length && (reason === 'last_page' ||
    (reason === 'scroll_end' && (fits(current) || verifiedRows(state, current.table))) ||
    (reason === 'current_window' && current.table.coverage?.scope === 'rendered'));
  // A failed restore leaves the old cursor and unacknowledged rows intact.
  const rows = mismatch ? [] : state.buffer;
  const resumable = resume && resume !== 'restart';
  if (!mismatch) {
    if (resumable) {
      state.buffer = [];
      state.cursor = crypto.randomUUID();
      await storage.set({ [key]: state });
    } else await storage.remove(key);
  }
  return {
    summary: '列表扫描本批返回 ' + rows.length + ' 行，累计读取 ' + state.scanned + ' 行。停止原因 ' + reason,
    data: {
      scope: args.scope, reason, complete, issues: state.warnings, steps, columns: batch.columns, rows,
      progress: { rows: state.scanned - scannedBefore, pages: state.pages.length - pagesBefore },
      coverage: {
        pages: state.pages.length, firstPage: state.firstPage, lastPage: state.lastPage,
        throughRow: state.lastIndex, declaredRows: current.table.rowCount,
        scanned: state.scanned, matched: state.matched, skipped: state.skipped,
        duplicates: state.duplicates, conflicts: state.conflicts,
      },
      recovery: resume,
      firstRef: resume === 'restart' ? current.page.pagination?.firstRef : undefined,
      ...(resumable && { cursor: state.cursor, scrollTarget: current.area?.target ?? state.area?.target,
        nextRef: state.pending ? undefined : current.next?.ref }),
    },
  };
}

export type ScanData = Awaited<ReturnType<typeof scanList>>['data'];
