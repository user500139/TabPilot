import type { PageObservation } from './page';

import type { Args } from './tools';

export function observedLines(page: PageObservation) {
  return [
    ...page.text.split('\n'),
    ...page.tables?.flatMap(t => t.rows.flatMap(r => r.cells.filter((v): v is string => !!v))) ?? [],
    ...page.controls.flatMap(c => [c.label, c.value ?? '', ...c.options?.filter(o => o.selected).map(o => o.label) ?? []]),
  ];
}

function incompleteText(page: PageObservation) {
  return (page.textTruncated ?? page.truncated) || (page.controlsTruncated ?? page.truncated) ||
    page.controls.some(c => c.valueLength !== undefined || c.labelTruncated || c.selectionTruncated) ||
    page.tables?.some(t => t.truncated);
}

export function conditionMet(args: Args, page: PageObservation, before?: PageObservation) {
  const key = String(args.subject), expected = String(args.expected);
  const [number = 0, row = 0, col = 0] = key.split(',').map(Number);
  const table = page.tables?.[number - 1];
  const candidates = page.controls.filter(c => key.startsWith('r-') ? c.ref === key : c.label === key);
  const control = candidates.length === 1 ? candidates[0] : undefined;
  switch (args.condition) {
    case 'text': return observedLines(page).some(line => line.includes(expected));
    case 'textGone': return !incompleteText(page) && !observedLines(page).some(line => line.includes(expected));
    case 'dialogOpen': return !!page.dialogCount;
    case 'dialogClosed': return !page.dialogCount;
    case 'idle': return !page.busy && !page.tables?.some(t => t.coverage?.busy);
    case 'visible': return !!candidates.length;
    case 'hidden': return !!key.trim() && !(page.controlsTruncated ?? page.truncated) && !candidates.length &&
      (key.startsWith('r-') || !page.controls.some(c => c.labelTruncated && key.startsWith(c.label))) &&
      (!key.startsWith('r-') || !!before?.controls.some(c => c.ref === key));
    case 'enabled': return !!control && !control.disabled && !control.blocked;
    case 'disabled': return control?.disabled === true;
    case 'checked': case 'unchecked': return control?.checked === (args.condition === 'checked');
    case 'expanded': case 'collapsed': return control?.expanded === (args.condition === 'expanded');
    case 'value': return !!control && !control.valueLength && control.value === expected;
    case 'url': return page.url.includes(expected);
    case 'urlChanged': return !!before && (page.url !== before.url || page.pageVisit !== before.pageVisit);
    case 'tableChanged': {
      const rows = (p: PageObservation) => p.tables?.[number - 1]?.rows.map(r => [r.index, r.cells]);
      return !!table && !table.coverage?.busy && !!before && JSON.stringify(rows(page)) !== JSON.stringify(rows(before));
    }
    case 'cell': {
      if (!table || table.coverage?.busy || col < 1 || row < 1) return false;
      const index = table?.columnIndexes?.indexOf(col) ?? col - 1;
      return table?.rows.find(r => r.index === row)?.cells[index] === expected;
    }
    default: return false;
  }
}

export async function waitForPage(args: Args, read: () => Promise<PageObservation>, active: () => void, baseline?: PageObservation) {
  const deadline = Date.now() + Number(args.timeoutMs);
  for (;;) {
    active();
    const page = await read();
    active();
    baseline ??= page;
    const matched = conditionMet(args, page, baseline);
    if (matched || Date.now() >= deadline) return {
      summary: matched ? '已核实网页条件' : args.condition === 'textGone' && incompleteText(page)
        ? '观察内容有截断，无法确认文字已消失。请用 dom_read 补读目标字段或页面。'
        : '等待到期，尚未核实网页条件',
      data: { status: matched ? 'matched' : 'timed_out', page },
    };
    await new Promise(resolve => setTimeout(resolve, Math.min(180, deadline - Date.now())));
  }
}

/** Compare visible text nodes, including their multiplicity. The same topic can already appear in a heading. */
function addedLines(before: PageObservation | undefined, after: PageObservation) {
  const counts = new Map<string, number>();
  if (before && before.url === after.url) {
    for (const line of observedLines(before)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return observedLines(after).filter((line) => {
    const count = counts.get(line) ?? 0;
    if (count) counts.set(line, count - 1);
    return !count && line.trim().length > 0;
  });
}

export type WriteObservationStatus = 'matched' | 'observed' | 'timed_out';

export async function observeAfterWrite(
  before: PageObservation | undefined,
  targets: string[],
  read: () => Promise<PageObservation>,
  revision: () => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<{ observation: PageObservation; status: WriteObservationStatus; evidence: string[] }> {
  const deadline = Date.now() + 4000;
  let previous = before;
  let lastRevision: string | undefined;
  let observation: PageObservation | undefined;
  for (;;) {
    signal.throwIfAborted();
    const expired = Date.now() >= deadline;
    const currentRevision = targets.length && !expired ? await revision() : undefined;
    // Most async waits only check the cheap document revision. Always take a final snapshot on timeout.
    if (!observation || currentRevision === undefined || currentRevision !== lastRevision) {
      observation = await read();
      signal.throwIfAborted();
      const added = addedLines(previous, observation);
      const match = targets.length
        ? added.find((line) => targets.some((target) => line.includes(target.trim())))
        : undefined;
      if (!targets.length || match || expired) {
        const status = match ? 'matched' : targets.length ? 'timed_out' : 'observed';
        const evidence = match ? [match] : addedLines(before, observation).slice(0, 6);
        return { observation, status, evidence };
      }
      previous = observation;
      lastRevision = currentRevision;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(180, Math.max(0, deadline - Date.now()))));
  }
}
