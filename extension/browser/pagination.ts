import type { Control, PageObservation } from './page';
import { pageNumber } from './page-number';

export const explicitNext = /^(?:下一页|下页|next page|go to (?:the )?next page)\s*[›»→>]?$/i;
export const next = /^(?:next\s*[›»→>]?|[›»→>])$/i;
export const previous = /^(?:[‹«←<]\s*)?(?:上一页|上页|prev(?:ious)?(?: page)?|go to (?:the )?previous page|[‹«←<])$/i;

export function pageLabel(label: string) {
  const digits = /^(?:(?:go to )?page\s*|第\s*)?([1-9]\d*)\s*页?$/i.exec(label)?.[1];
  if (digits && Number.isSafeInteger(Number(digits))) return Number(digits);
}

// Sparse ranges can include links to the first and last pages. A consecutive
// pair elsewhere in the range says nothing about the current page.
export function supportsPage(ascending: number[], page?: number) {
  return ascending.some((n, index) => ascending[index + 1] === n + 1 &&
    (page === undefined || n === page || n + 1 === page));
}

type Observation = Pick<PageObservation, 'url' | 'controls' | 'pagination'>;
type Strip = { control: Control; page: number; members: Control[] };

// A projection of the interactive controls can retain the page numbers even
// when wrappers, icons and non-interactive gaps obscure their DOM siblings.
// It is evidence for a suggestion. Only the live document can approve a target.
export function numberedNext({ url, controls, pagination }: Observation): Strip | undefined {
  const fromUrl = pageNumber(url);
  const page = pagination?.page ?? fromUrl;
  if (!page || (fromUrl && fromUrl !== page)) return;
  let match: Strip | undefined;
  let start = -1;
  const numbers: number[] = [];
  for (const [index, control] of controls.entries()) {
    const label = control.label.trim();
    if (control.truncated || control.rowHint || !/^(?:button|link|clickable)$/.test(control.role)) {
      start = -1;
      continue;
    }
    if (previous.test(label)) {
      start = index;
      numbers.length = 0;
      continue;
    }
    if (start < 0) continue;
    if (/^(?:…|[.·•]{3})$/.test(label)) continue;
    if (next.test(label) || explicitNext.test(label)) {
      if (supportsPage(numbers, page) && (!control.pager?.page || control.pager.page === page)) {
        if (match) return; // Two lists in view. Require an explicit, scoped pager.
        match = { control, page, members: controls.slice(start, index + 1) };
      }
      start = -1;
      continue;
    }
    const n = pageLabel(label);
    if (!n || n <= (numbers.at(-1) ?? 0) || ((control.selected || control.pressed === true) && n !== page)) {
      start = -1;
      continue;
    }
    numbers.push(n);
  }
  return match;
}

export function recognizePagination(
  observation: Observation,
  candidate: (control: Control, members: Control[]) => { disabled: boolean; page?: number } | undefined,
) {
  if (observation.controls.some(c => c.pager)) return;
  const strip = numberedNext(observation);
  if (!strip) return;
  const { control, members, page } = strip;
  const live = candidate(control, members);
  if (!live || (live.page && live.page !== page)) return;
  control.pager = { page };
  control.disabled ||= live.disabled;
  observation.pagination = { page };
}
