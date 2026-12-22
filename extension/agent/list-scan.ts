import type { PageObservation } from '../browser/page';
import type { Args } from '../browser/tools';
import { historyStore as db } from '../history';
import type { BrowserSession } from './browser-session';
import { consumedPage, rowBatch, verifiedRows, warn, wholePage, type RowState } from './list-rows';
import { forgetQuery, rememberQuery, resumeQuery, type SavedQuery } from './list-query';
import { preparePageSize } from './list-resize';
import { fits, hash, listSource, sameSource, type Area, type Filters, type ListWindow, type Pager } from './list-source';

type Session = Pick<BrowserSession, 'read' | 'prepare' | 'execute' | 'target'>;
type Storage = Pick<chrome.storage.StorageArea, 'set' | 'get' | 'remove'>;
type Operation = 'next' | 'scroll' | 'reset';
type Recovery = 'continue' | 'next_page' | 'restore' | 'verify' | 'restart';

interface Checkpoint extends RowState {
  cursor: string;
  identity: string;
  goal: string;
  coverageKey?: string;
  pageSize?: number;
  query?: SavedQuery;
  filters: Filters;
  pager?: Pager;
  area?: Area;
  firstPage?: number;
  position: string;
  content: string;
  route: string;
  top: number;
  whole?: boolean;
  boundary: boolean;
  reset: boolean;
  pending?: Operation;
  pendingEnd?: boolean;
}

function staticTable(view: ListWindow) {
  return !!view.table.coverage?.wholeTable && !!view.table.coverage.domRange && wholePage(view.table);
}

function location(window: ListWindow) {
  const { position, content, route, area } = window;
  return { position, content, route, top: area?.top ?? 0, whole: staticTable(window) };
}

function begin(start: ListWindow): Checkpoint {
  return {
    cursor: crypto.randomUUID(), identity: start.identity, goal: start.goal, filters: start.filters,
    coverageKey: start.coverageKey, pageSize: start.pageSize,
    ...location(start), boundary: false, reset: false, offset: 0,
    firstPage: start.number, lastPage: start.number, pages: [start.content],
    seen: {}, scanned: 0, matched: 0, duplicates: 0, conflicts: 0, skipped: 0, lastIndex: 0,
    warnings: [], buffer: [],
  };
}

// A scroll may reveal only the pager. A full static table can also span
// multiple bounded scrolls; intermediate moves must retain the same revision.
function verifiedScroll(state: Checkpoint, to: ListWindow) {
  if (!to.area || to.area.top <= state.top || to.page.busy || to.page.dialogCount ||
      !consumedPage(state, to.table)) return false;
  if (state.whole) return staticTable(to) && verifiedRows(state, to.table);
  return to.area.top + 0.5 >= to.area.max;
}

// Accept a transition only after checking all its evidence. In particular, a
// click without a receipt may be verified from a later observation, never replayed.
function advance(state: Checkpoint, to: ListWindow, action: Operation, restoring: boolean) {
  if (!sameSource(state, to)) return 'source_or_filters_changed';
  if (state.route !== to.route) return restoring ? 'checkpoint_mismatch' : 'source_or_filters_changed';

  const sameRows = action === 'scroll' && to.content === state.content;
  if (action === 'next') {
    if (restoring && (!state.route || !state.lastPage || !to.number)) return 'checkpoint_mismatch';
    if (state.lastPage && to.number && state.lastPage + 1 !== to.number) return 'page_gap';
    if (to.content === state.content || state.pages.includes(to.content)) return 'repeated_page';
    if (!state.lastPage || !to.number) warn(state, 'unknown_page_numbers');
    // A new page may keep the old scroll position. Never consume its tail
    // until the top has been restored, even if that requires another batch.
    state.reset = !!to.area && to.area.top > 0 && !staticTable(to);
    state.pages.push(to.content);
    state.lastIndex = 0;
    delete state.domRange;
    state.lastPage = to.number;
  } else {
    if (state.lastPage && to.number && state.lastPage !== to.number) return 'page_changed';
    if (!to.area || (action === 'reset' ? to.area.top >= state.top : to.area.top <= state.top))
      return 'scroll_stalled';
    if (state.whole && (!staticTable(to) || state.content !== to.content ||
        !verifiedRows(state, to.table))) return 'source_changed';
    if (sameRows && !verifiedScroll(state, to)) return 'unchanged_rows';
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
  if (!sameRows) state.offset = 0;
  delete state.pending;
  delete state.pendingEnd;
}

function restore(state: Checkpoint, current: ListWindow, singlePage: boolean) {
  if (state.pending === 'scroll' && !singlePage && state.lastPage && current.number &&
      current.number !== state.lastPage) {
    // A pending scroll never issued a click. A manual next page is safe
    // only if all rows were already consumed before that scroll. Older
    // checkpoints have a native range but no explicit pendingEnd flag.
    const range = state.domRange;
    const covered = state.pendingEnd ?? (!!range && range.last >= range.first &&
      state.lastIndex === range.last && state.scanned >= range.last - range.first + 1);
    if (covered && state.offset && !state.warnings.length && !current.page.busy && !current.page.dialogCount)
      return advance(state, current, 'next', true);
    return 'page_changed';
  }
  if (state.pending) return advance(state, current, state.pending, true);
  if (state.whole && (!staticTable(current) || state.domRange?.revision !== current.table.coverage?.domRange?.revision) &&
      state.lastPage === current.number) return 'checkpoint_mismatch';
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
  if (table.coverage?.scope === 'rendered' && table.coverage.renderedRows !== undefined && !wholePage(table))
    warn(state, 'unverified_window');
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
  // "rendered" covers the table's DOM, not controls below the fold. A
  // pager can be unnumbered and have no actionable ref until scrolled to.
  if (!singlePage && !next && !state.lastPage && (window.page.offscreenPager || window.page.controlsTruncated ||
      window.page.scrollAreas?.some(a => (a.target === 'document' || a.target === table.verticalTarget) &&
        (a.top + 0.5 < a.max || (!scroll && a.top > 0))))) {
    warn(state, 'unverified_pagination');
    return 'unverified_pagination';
  }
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

function scrollDown(current: ListWindow) {
  const area = current.area!;
  const distance = staticTable(current) ? Math.ceil(area.max - area.top) : Math.floor(area.rect.h * 0.75);
  return Math.max(1, Math.min(4000, distance));
}

// A batch is one journaled write. Every scroll or click still uses the live
// action preflight. A possible submission stops the batch before dispatch.
async function move(
  browser: Session, current: ListWindow, action: Operation, check: () => void, beforeDispatch: () => Promise<void>,
) {
  const match = action === 'scroll' && staticTable(current) && current.page.pagerMatch;
  const name = action === 'next' ? 'dom_click' : match ? 'dom_reveal' : 'dom_scroll';
  const args = action === 'next'
    ? { ref: current.next!.ref, externalEffect: false, confirmBeforeAction: false, waitForText: [] }
    : match ? { match, waitForText: [] }
    : { target: current.area!.target, axis: 'y', waitForText: [],
        delta: action === 'reset' ? -Math.min(4000, Math.ceil(current.area!.top))
          : scrollDown(current) };
  check();
  const prepared = await browser.prepare(name, args, current.page);
  if (prepared.permission) return;
  check();
  await beforeDispatch();
  check();
  const result = await browser.execute(name, args, undefined, prepared.clickTarget?.ref, current.page, []);
  if (result.followed || !result.after || result.result.receipt?.delivery === 'different') return;
  return result.after.observation;
}

type Owner = { runId: string; callId: string };
type Stored = Checkpoint & { delivery?: Owner & { previousCursor: string; data: ScanData } };

function batchData(
  state: Checkpoint, current: ListWindow, scope: unknown, columns: string[], steps: number,
  reason: string, mismatch: boolean, scannedBefore: number, pagesBefore: number,
) {
  const resume: Recovery | undefined = mismatch ? (state.pending ? 'verify' : 'restore') : recovery(state, reason);
  const atEnd = !resume && (reason === 'last_page' ||
    (reason === 'scroll_end' && (fits(current) || verifiedRows(state, current.table))) ||
    (reason === 'current_window' && current.table.coverage?.scope === 'rendered'));
  // Pager totals refer to logical records. A record may occupy multiple
  // physical rows, so verify the page count, not the number of scanned rows.
  const { total, pageSize, page } = current.page.pagination ?? {};
  if (scope === 'list' && atEnd && total !== undefined && Number.isSafeInteger(total) && total >= 0 &&
      pageSize && Number.isSafeInteger(pageSize.value) && pageSize.value > 0 && page === state.lastPage &&
      Math.ceil(total / pageSize.value) !== state.lastPage) warn(state, 'page_count_changed');
  const complete = atEnd && !state.warnings.length;
  return {
    listId: state.goal, batchId: crypto.randomUUID(), coverageKey: state.coverageKey, pageSize: state.pageSize,
    scope, reason, complete, issues: state.warnings, steps, columns, rows: mismatch ? [] : state.buffer,
    progress: { rows: state.scanned - scannedBefore, pages: state.pages.length - pagesBefore },
    coverage: {
      pages: state.pages.length, firstPage: state.firstPage, lastPage: state.lastPage,
      throughRow: state.lastIndex, declaredRows: current.table.rowCount,
      scanned: state.scanned, matched: state.matched, delivered: state.matched - state.buffer.length,
      skipped: state.skipped, duplicates: state.duplicates, conflicts: state.conflicts,
    },
    recovery: resume,
    firstRef: resume === 'restart' ? current.page.pagination?.firstRef : undefined,
    ...(resume && resume !== 'restart' && { cursor: state.cursor,
      scrollTarget: current.area?.target ?? state.area?.target,
      nextRef: state.pending ? undefined : current.next?.ref }),
  };
}

export type ScanData = ReturnType<typeof batchData> & { resize?: { from: number; to: number } };

function receipt(data: ScanData, acknowledge?: () => Promise<void>, replayed = false) {
  const summary = (replayed ? '重放未交付的扫描批次，未重复操作。' : '') +
    '列表扫描本批返回 ' + data.rows.length + ' 行，累计读取 ' + data.coverage.scanned + ' 行。停止原因 ' + data.reason;
  return { summary, data, acknowledge, replayed };
}

// An action marked "succeeded" does not imply that Pi has stored the result.
// Check the original tool message, including its batch and row count, before
// freeing the pending rows. A lost acknowledgement is safe to check again.
async function persisted({ runId, callId, data }: NonNullable<Stored['delivery']>) {
  const reading = await db.reading(runId, callId) as Partial<ScanData> | undefined;
  return reading?.batchId === data.batchId && reading.rows?.length === data.rows.length;
}

async function offer(
  storage: Storage, key: string, state: Checkpoint, previousCursor: string,
  data: ScanData, owner: Owner, queryScope: string, replayed = false,
) {
  const delivery = { ...owner, previousCursor, data };
  await storage.set({ [key]: { ...state, buffer: [], delivery } });
  return receipt(data, async () => {
    const stored = (await storage.get(key))[key] as Stored | undefined;
    if (stored?.delivery?.data.batchId !== data.batchId || stored.delivery.callId !== owner.callId ||
        stored.delivery.runId !== owner.runId || !await persisted(delivery)) return;
    delete stored.delivery;
    if (data.cursor) await storage.set({ [key]: stored });
    else {
      await storage.remove(key);
      forgetQuery(queryScope);
    }
  }, replayed);
}

export async function scanList(
  browser: Session, initial: PageObservation, args: Args, conversation: string, check: () => void,
  storage: Storage = chrome.storage.session, owner?: Owner,
) {
  const deadline = Date.now() + 20_000;
  const tab = browser.target?.tabId;
  const key = 'list-scan-' + await hash([conversation, tab]);
  const queryScope = (state?: Checkpoint) => JSON.stringify([key, initial.origin, state?.identity]);
  const saved = args.cursor ? (await storage.get(key))[key] as Stored | undefined : undefined;
  if (args.cursor && !saved) throw new Error('扫描断点已失效，请核对后重新开始');
  if (saved?.delivery && await persisted(saved.delivery)) {
    // Resume after a disconnect between Pi's durable write and our cleanup.
    if (!saved.delivery.data.cursor) {
      await storage.remove(key);
      forgetQuery(queryScope(saved));
      throw new Error('扫描末批已交付，请用 read_operations 核对历史结果。');
    }
    delete saved.delivery;
  }
  const setup = await preparePageSize(browser, initial, args, check);
  initial = setup.initial;
  args = resumeQuery(setup.args, saved?.query, queryScope(saved));
  const source = listSource(initial, args, saved);
  const { scroll } = source;
  // Keep a window-based checkpoint window-based through the rest of its
  // current page. Upgrading its row array mid-batch would change the offset.
  const tableIndex = args.mode !== 'current' && Number(args.source);
  const read = (enhance: boolean) => enhance && tableIndex ? browser.read(tableIndex) : browser.read();
  let current = await source.start(await read(!saved || !!saved.whole));
  if (browser.target?.tabId !== tab || (saved && (
      (args.cursor !== 'latest' && saved.cursor !== args.cursor && saved.delivery?.previousCursor !== args.cursor) ||
      saved.identity !== current.identity)))
    throw new Error('扫描断点已失效或列表、筛选条件已变化，请核对后重新开始');

  if (saved?.delivery) {
    if (!owner || !sameSource(saved, current) || saved.route !== current.route)
      throw new Error('请先恢复原列表与筛选条件，再用 latest 取回未交付的批次。');
    const { data, previousCursor } = saved.delivery;
    // Reissue only live handles. The original rows and batchId stay unchanged.
    const here = current.position === saved.position;
    return offer(storage, key, saved, previousCursor, {
      ...data, nextRef: here && data.nextRef ? current.next?.ref : undefined,
      scrollTarget: here && data.scrollTarget ? current.area?.target : undefined,
      firstRef: here && data.firstRef ? current.page.pagination?.firstRef : undefined,
    }, owner, queryScope(saved), true);
  }

  const state = saved ?? begin(current);
  const batch = rowBatch(state, current.table, args, scroll, check);
  const scannedBefore = state.scanned;
  const pagesBefore = state.pages.length;
  const mismatch = saved && restore(state, current, source.singlePage);
  if (!mismatch) {
    state.query = rememberQuery(args, current.table.columns, queryScope(state));
    state.pager = source.pager;
    state.area = source.area;
  }
  if (!saved) {
    if (scroll && state.top > 0 && !state.whole) {
      if (args.scope === 'sample') warn(state, 'started_after_top');
      else state.reset = true;
    }
    if (!args.source) warn(state, 'link_rows_only');
  }

  let steps = setup.steps;
  async function step(action: Operation) {
    const fresh = await source.read(await read(!!state.whole));
    if (!fresh || fresh.identity !== state.identity || fresh.position !== state.position ||
        (state.whole && (!staticTable(fresh) || !verifiedRows(state, fresh.table))) ||
        browser.target?.tabId !== tab || fresh.next?.ref !== current.next?.ref || fresh.area?.target !== current.area?.target)
      return 'source_changed';
    const after = await move(browser, fresh, action, check, async () => {
      state.pending = action;
      if (action === 'scroll') state.pendingEnd = consumedPage(state, fresh.table) &&
        (staticTable(fresh) || fresh.area!.top + scrollDown(fresh) + 0.5 >= fresh.area!.max);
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
          (action === 'reset' ? candidate.area?.top !== state.top :
            candidate.content !== state.content || (action === 'scroll' && verifiedScroll(state, candidate)))) {
        const failure = advance(state, candidate, action, false);
        if (!failure) current = candidate;
        return failure;
      }
      if (Date.now() >= until) return 'wait_timeout';
      previous = candidate?.position;
      await new Promise(resolve => setTimeout(resolve, 100));
      check();
      page = await read(action === 'next' || !!state.whole);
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
      const pagerReady = state.whole && current.next && (current.next.disabled || !current.next.blocked);
      const down = scroll && !!area && area.top + 0.5 < area.max && !pagerReady;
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
  // A failed restore never advances the cursor or consumes pending rows.
  const previousCursor = state.cursor;
  if (!mismatch) state.cursor = crypto.randomUUID();
  const data: ScanData = batchData(state, current, args.scope, batch.columns, steps, reason, !!mismatch,
    scannedBefore, pagesBefore);
  if (setup.resize) data.resize = setup.resize;
  if (mismatch) return receipt(data);
  if (owner) return offer(storage, key, state, previousCursor, data, owner, queryScope(state));

  // In-process readers have no separate host delivery boundary.
  if (data.cursor) await storage.set({ [key]: { ...state, buffer: [] } });
  else {
    await storage.remove(key);
    forgetQuery(queryScope(state));
  }
  return receipt(data);
}
