import { maxScanRows, type PageObservation, type PageSize } from '../browser/page';
import type { Args } from '../browser/tools';
import type { BrowserSession } from './browser-session';
import { projection } from './list-rows';
import { compatibleResize, listSource, sameSource } from './list-source';

type Session = Pick<BrowserSession, 'read' | 'prepare' | 'execute' | 'target'>;
type Setup = { initial: PageObservation; args: Args; steps: number; resize?: { from: number; to: number } };

// Never select an unbounded "all" value. The largest finite page that our
// private table reader can handle avoids both extra requests and huge pages.
function larger(size: PageSize, total?: number) {
  const options = size.options?.filter(o => o.size > size.value && o.size <= maxScanRows)
    .sort((a, b) => a.size - b.size);
  return options?.find(o => total && o.size >= total) ?? options?.at(-1);
}

function firstTable(page: PageObservation, source: number) {
  const table = page.tables?.[source - 1];
  if (page.pagination?.page === 1 && !page.busy && !page.dialogCount && !page.controlsTruncated &&
      table && !table.kind && !table.coverage?.busy && page.tables?.filter(t => !t.kind).length === 1) return table;
}

const stale = () => new Error('分页容量或列表已变化，未继续扫描。请重新观察页码、筛选及排序，必要时用 list_fixed。');

// Preflight only a fresh enumeration. Neither a cursor nor rows from a
// different pagination layout may enter the new scan.
export async function preparePageSize(browser: Session, initial: PageObservation, args: Args, check: () => void): Promise<Setup> {
  const setup = { initial, args, steps: 0 };
  if (args.scope === 'list_fixed') return { ...setup, args: { ...args, scope: 'list' } };
  if (args.scope !== 'list' || args.cursor || args.mode === 'current') return setup;
  const source = Number(args.source), limit = Number(args.limit);
  const size = initial.pagination?.pageSize, total = initial.pagination?.total;
  const table = firstTable(initial, source);
  if (!table || !size || size.value >= maxScanRows || total !== undefined && total <= size.value ||
      size.options && !larger(size, total) ||
      initial.controls.some(c => c.pager && c.disabled)) return setup;

  const target = table.verticalTarget ?? 'document';
  const area = (p: PageObservation) => p.scrollAreas?.find(a => a.target === target);
  const position = area(initial);
  const distance = size.ref ? 0 : position && position.max - position.top;
  // A deep or ambiguous offscreen picker is optional. Do not spend a small
  // batch reaching it. Reserve room to return, and for the scan itself.
  if (distance === undefined || distance > 4000 || (!size.ref && !distance) ||
      limit < (distance ? 5 : 3) || position && position.top > 4000 && distance) return setup;
  // Validate the query before changing anything, even the scroll position.
  projection(table, args);
  const tab = browser.target?.tabId;
  let page = await browser.read();
  const before = listSource(initial, args);
  let anchor = await before.start(page);
  if (!anchor.coverageKey) return setup;
  const stable = () => {
    check();
    if (!tab || browser.target?.tabId !== tab) throw stale();
  };
  async function act(name: string, input: Args) {
    stable();
    const params = { ...input, waitForText: [] };
    const prepared = await browser.prepare(name, params, page);
    stable();
    if (prepared.permission || prepared.clickTarget?.uncertain || setup.steps >= limit) throw stale();
    const outcome = await browser.execute(name, params, undefined, prepared.clickTarget?.ref, page, []);
    stable();
    if (outcome.followed || !outcome.after || outcome.result.receipt?.delivery === 'different') throw stale();
    page = outcome.after.observation;
    setup.steps++;
  }
  const click = (ref: string) => act('dom_click', { ref, externalEffect: false, confirmBeforeAction: false });
  const scroll = (delta: number) => act('dom_scroll', { target, axis: 'y', delta });
  const original = async (expectedRef?: string) => {
    const current = page.pagination?.pageSize;
    if (!firstTable(page, source) || current?.value !== size.value || page.url !== initial.url ||
        expectedRef && current.ref !== expectedRef || page.pagination?.total !== total) throw stale();
    // A scroll may expose new fields. Keep all observed filter values for
    // the next check, including fields that leave the viewport.
    const fresh = await before.read(page);
    if (!fresh?.coverageKey || !sameSource(anchor, fresh)) throw stale();
    anchor = { ...fresh, filters: { ...anchor.filters, ...fresh.filters } };
    return current;
  };
  async function settle(ready: () => boolean, timeout: number) {
    const end = Date.now() + timeout;
    while (!ready() && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 120));
      stable();
      page = await browser.read();
    }
    return ready();
  }

  if (distance) await scroll(Math.ceil(distance));
  let control = await original(size.ref);
  const opener = !control.options ? control.ref : undefined;
  if (opener) {
    await click(opener);
    await settle(() => !!page.pagination?.pageSize?.options, 800);
    control = await original(opener);
  }
  // An unlinked portal is usable only if opening this picker revealed it.
  const choice = !opener && control.options?.some(o => o.ref) ? undefined : larger(control, total);
  if (choice?.ref) await click(choice.ref);
  else if (choice?.value && control.ref) await act('dom_select', { ref: control.ref, value: choice.value });
  else if (opener && (control.options || page.controls.some(c => c.ref === opener && c.expanded)))
    await click(opener);

  if (choice) {
    // Many pickers change the URL and label before the async page arrives.
    // A larger first slice of a native table must contain additional rows.
    const old = table.coverage;
    const ready = () => {
      const current = firstTable(page, source);
      return !!current && page.pagination?.pageSize?.value === choice.size &&
        (!size.queryKey || page.pagination.pageSize.queryKey === size.queryKey) &&
        (!old?.domRange || (current.coverage?.renderedRows ?? 0) > old.renderedRows);
    };
    if (!await settle(ready, 4000)) throw stale();
  }
  const offset = (position?.top ?? 0) - (area(page)?.top ?? 0);
  if (offset && Math.abs(offset) <= 4000) await scroll(offset);
  if (!choice) {
    await before.start(page);
    return { ...setup, initial: page };
  }
  const updated = firstTable(page, source);
  if (!updated || !await compatibleResize(initial, page, source)) throw stale();
  const next = page.controls.find(c => c.pager);
  const nextRef = args.mode === 'scroll' ? '' : next?.ref ?? '';
  const scrollTarget = updated.verticalTarget ?? args.scrollTarget;
  const mode = !nextRef ? 'scroll' : scrollTarget ? 'both' : 'page';
  return { ...setup, initial: page, args: { ...args, mode, nextRef, scrollTarget },
    resize: { from: size.value, to: choice.size } };
}
