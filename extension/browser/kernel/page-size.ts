import { pageSizeKey } from '../page-number';
import type { Control, PageSize } from '../page';
import { disabled, type PageView } from './dom';
import { intent } from './intent';
import { privateSelector } from './privacy';
import type { RefEntry } from './state';
import { composedClosest, isElement } from './tree';
import { visible } from './viewport';

const picker = 'select,input[readonly],[role="combobox"],button[aria-haspopup="listbox"]';
const unsafe = 'form,[role=form],a[href],[form],[formaction],[contenteditable=true],table,[role=grid],[role=tablist],dialog,[role=dialog]';
const sizeName = /^(?:每页(?:显示)?(?:条数|行数|数量)?|(?:rows|items|records|results) per page|page size)\s*[:：]?$/i;
const withUnit = /^(?:每页(?:显示)?\s*)?([1-9]\d{0,5})\s*(?:条(?:数据)?\s*\/\s*页|行\s*\/\s*页|(?:rows?|items?|records?|results?)?\s*(?:per|\/)\s*page)$/i;

function size(text: string, named = false) {
  const value = text.trim().replace(/\s+/g, ' ');
  const digits = withUnit.exec(value)?.[1] ?? /^每页(?:显示)?\s*([1-9]\d{0,5})\s*[条行]$/.exec(value)?.[1];
  if (digits || named && /^[1-9]\d{0,5}$/.test(value)) return Number(digits ?? value);
}

function eligible(el: HTMLElement, view: PageView) {
  return !composedClosest(el, unsafe) && !el.querySelector(privateSelector) && visible(el) &&
    !view.isPrivate(el) && !disabled(el) && ![el.title, view.fieldLabel(el), el.getAttribute('data-action')]
      .some(v => v && intent(v, true) === 'commit');
}

function nativeOptions(select: HTMLSelectElement, control: Control) {
  if (control.truncated || !control.options || control.options.length !== select.options.length) return;
  return control.options.flatMap((option, i) => {
    const count = size(option.label, true);
    const node = select.options[i]!;
    if (!count || option.disabled || node.hidden || node.label !== option.label ||
        node.value !== option.value || size(node.value, true) !== count) return [];
    return [{ size: count, value: option.value }];
  });
}

// A portal can live outside the pager. A linked listbox may use plain
// numbers. Otherwise require a unique list of explicit per-page labels.
function menuOptions(el: HTMLElement, handles: Map<HTMLElement, Control>, view: PageView, current: number) {
  const id = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
  const linked = id && (el.getRootNode() as Document | ShadowRoot).getElementById(id);
  if (id && !linked) return;
  const groups = new Map<Element, NonNullable<PageSize['options']>>();
  for (const [node, c] of handles) {
    if (node === el || node.ownerDocument !== el.ownerDocument || c.rowHint || c.blocked || c.disabled ||
        !['option', 'clickable', 'button'].includes(c.role)) continue;
    const list = node.closest('ul,ol,[role=listbox],[role=menu]');
    if (!list || list.contains(el) || linked && !linked.contains(node) ||
        !linked && !floatingList(list, el)) continue;
    const count = size(c.label, !!linked);
    if (!count || size(node.innerText, !!linked) !== count || !eligible(node, view) ||
        node.querySelector('a,button,input,select,textarea')) continue;
    const group = groups.get(list) ?? [];
    group.push({ size: count, ref: c.ref });
    groups.set(list, group);
  }
  const candidates = [...groups.values()].filter(group => group.length > 1 &&
    group.some(o => o.size === current) && new Set(group.map(o => o.size)).size === group.length);
  if (candidates.length === 1) return candidates[0];
}

function floatingList(list: Element, trigger: HTMLElement) {
  const box = list.getBoundingClientRect(), anchor = trigger.getBoundingClientRect();
  if (box.right < anchor.left || box.left > anchor.right ||
      box.bottom + 80 < anchor.top || box.top > anchor.bottom + 80) return false;
  for (let node: Element | null = list; node && !node.contains(trigger); node = node.parentElement)
    if (['absolute', 'fixed'].includes(getComputedStyle(node).position)) return true;
  return false;
}

function totalIn(group: HTMLElement, view: PageView) {
  const totals = new Set<number>();
  for (const el of group.querySelectorAll<HTMLElement>('span,div,p,output,small')) {
    if (el.childElementCount || !visible(el) || view.isPrivate(el)) continue;
    const raw = view.safe(el.innerText.trim());
    const match = /^(?:共(?:计)?\s*|total\s*:?\s*)([\d,]+)\s*(?:条(?:数据|记录)?|行|items?|rows?|results?)?$/i.exec(raw) ??
      /^\d[\d,]*\s*[-–]\s*\d[\d,]*\s+of\s+([\d,]+)$/i.exec(raw);
    if (match?.[1] && /^[1-9]\d{0,2}(?:,\d{3})*$|^[1-9]\d*$/.test(match[1])) {
      const total = Number(match[1].replaceAll(',', ''));
      if (Number.isSafeInteger(total)) totals.add(total);
    }
  }
  if (totals.size === 1) return [...totals][0];
}

// Start at the single verified Next control. Never search the rest of
// the document for an input that happens to contain a matching number.
export function observePageSize(view: PageView, next: HTMLElement, controls: Control[], refs: Map<string, RefEntry>) {
  if (next.ownerDocument !== document) return;
  let group = next.parentElement;
  for (let i = 0; group && i < 6; i++, group = group.parentElement) {
    if (group.matches('html,body,main,' + unsafe) || group.querySelector('table,[role=grid],form,[role=form]')) return;
    const matches = Array.from(group.querySelectorAll<HTMLElement>(picker)).flatMap(el => {
      if (!eligible(el, view) || isElement(el, HTMLSelectElement) && el.multiple ||
          isElement(el, HTMLInputElement) && el.type !== 'text') return [];
      const text = isElement(el, HTMLSelectElement) ? el.selectedOptions[0]?.label :
        isElement(el, HTMLInputElement) ? el.value : el.innerText;
      const value = text && size(view.safe(text), sizeName.test(view.fieldLabel(el).trim()));
      return value ? [{ el, value }] : [];
    });
    if (matches.length > 1) return;
    if (!matches.length) continue;
    const { el, value } = matches[0]!;
    const handles = new Map(controls.map(c => [refs.get(c.ref)!.node, c]));
    const control = handles.get(el);
    const pageSize: PageSize = { value, queryKey: pageSizeKey(view.publicUrl(location.href), value) };
    if (control && !control.disabled && !control.blocked && !control.rowHint) {
      pageSize.ref = control.ref;
      pageSize.options = isElement(el, HTMLSelectElement)
        ? nativeOptions(el, control) ?? [] : menuOptions(el, handles, view, value);
    }
    return { pageSize, total: totalIn(group, view) };
  }
}
