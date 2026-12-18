import { isPrivate as protectedField, privateSelector, scanPrivacy } from './privacy';
import { newHandle, type PageState } from './state';
import { viewport, visible } from './viewport';

export const trim = (v: string, n: number) => v.replace(/\s+/g, ' ').trim().slice(0, n);
export const controlsSelector =
  'a[href],button,select,textarea,input:not([type="hidden"]),[contenteditable]:not([contenteditable="false"]),[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="slider"],[role="combobox"],[role="textbox"],[role="menuitem"],[role="switch"],[role="radio"],[role="option"],summary,canvas';
export const disabled = (el: HTMLElement) =>
  el.matches(':disabled') || Boolean(el.closest('[inert],[aria-disabled="true"]'));

const tableSelector = 'table,[role="grid"],[role="table"]';
const rowSelector = 'tr,[role="row"]';
const cellSelector = 'td,th,[role="cell"],[role="gridcell"],[role="rowheader"]';
function rowKey(row: HTMLElement) {
  return row.getAttribute('data-row-key') ?? row.getAttribute('data-row-id') ??
    row.getAttribute('data-key') ?? row.getAttribute('data-id') ?? row.getAttribute('aria-rowindex');
}

function describeRows(
  { inViewport, centerReceivesPointer }: ReturnType<typeof viewport>,
  isPrivate: (el: HTMLElement) => boolean,
  customControl: (el: HTMLElement) => boolean,
  safe: (text: string) => string,
  observing: boolean,
) {
  // Only pair a pinned column with an overlapping table inside its own layout
  // container. A row number alone cannot identify a record after sorting.
  function underlyingRow(row: HTMLElement) {
    const table = row.closest<HTMLElement>(tableSelector);
    if (!table) return;
    let pin: HTMLElement | null = table;
    while (pin && pin !== document.body && !['absolute','sticky'].includes(getComputedStyle(pin).position))
      pin = pin.parentElement;
    const group = pin?.parentElement;
    if (!pin || pin === document.body || !group || group === document.body) return;
    const r = row.getBoundingClientRect();
    let match: HTMLElement | undefined;
    for (const peer of group.querySelectorAll<HTMLElement>(tableSelector)) {
      if (pin.contains(peer) || peer.contains(pin) || !inViewport(peer)) continue;
      const rect = peer.getBoundingClientRect();
      if (rect.left >= r.right || rect.right <= r.left) continue;
      for (const candidate of peer.querySelectorAll<HTMLElement>(rowSelector)) {
        if (candidate.closest(tableSelector) !== peer || !inViewport(candidate)) continue;
        const b = candidate.getBoundingClientRect();
        if (Math.abs(b.top - r.top) > 2 || Math.abs(b.bottom - r.bottom) > 2) continue;
        if (match || rowKey(row) !== rowKey(candidate)) return;
        match = candidate;
      }
    }
    return match;
  }
  const rowHints = new WeakMap<HTMLElement, { hint: string; key: string | null; cells: string[] }>();
  function rowContext(el: HTMLElement) {
    const cell = el.closest<HTMLElement>(cellSelector);
    const row = cell?.closest<HTMLElement>(rowSelector);
    if (!cell || !row) return;
    if (observing && rowHints.has(cell)) return rowHints.get(cell);
    const source = underlyingRow(row) ?? row;
    const cells: string[] = [];
    const names: string[] = [];
    for (const field of source.querySelectorAll<HTMLElement>(cellSelector)) {
      if (field === cell || field.closest(rowSelector) !== source || !inViewport(field) ||
          !centerReceivesPointer(field) || isPrivate(field) ||
          field.querySelector(privateSelector + ',input,textarea,select,[contenteditable],[aria-hidden="true"]')) continue;
      const text = safe(field.innerText).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      cells.push(text);
      const entry = field.querySelector<HTMLElement>('a[href],[role="link"],[onclick],span,[tabindex]');
      if (entry && (entry.matches('a[href],[role="link"]') || customControl(entry))) names.push(text);
    }
    // Keep the full row identity in the isolated world. Only a short display
    // hint crosses the boundary, even if two records share a long prefix.
    const parts = [...new Set([...names, ...cells])].slice(0, 2);
    const context = { hint: parts.join(' · ').slice(0, 160), key: rowKey(source), cells };
    rowHints.set(cell, context);
    return context;
  }
  return rowContext;
}

export type PageView = ReturnType<typeof pageView>;

// A view owns only data derived from this read. Keep persistent handles, probes,
// guards and their cleanup in the bound document's PageState.
export function pageView(state: PageState, observing = false) {
  const root = document.documentElement;
  const els = Array.from(document.querySelectorAll<HTMLElement>(controlsSelector));
  // A pointer inherited from a parent is not another separate action.
  function customControl(el: HTMLElement) {
    if (!(el instanceof HTMLElement)) return false;
    const explicit = el.hasAttribute('onclick') || el.tabIndex >= 0 || state.listenerNodes.has(el);
    if (!explicit && (getComputedStyle(el).cursor !== 'pointer' ||
        (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer'))) return false;
    if (el.matches('html,body,script,style,template,iframe,object,embed,label,form,input,option') ||
        el.closest(controlsSelector) || el.closest(privateSelector) ||
        el.querySelector(controlsSelector + ',' + privateSelector)) return false;
    return !!(el.innerText?.trim() || el.getAttribute('aria-label') || el.title);
  }
  function clickControl(hit: Element): HTMLElement | undefined {
    const native = hit.closest<HTMLElement>(controlsSelector);
    if (native) return native;
    for (let node: Element | null = hit; node; node = node.parentElement)
      if (node instanceof HTMLElement && customControl(node)) return node;
  }
  function fieldLabel(el: HTMLElement): string {
    const labels = (el as HTMLInputElement).labels;
    const publicText = (node: Element | null) =>
      node && !node.closest(privateSelector) && !node.querySelector(privateSelector) ? node.textContent || '' : '';
    return (
      el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => publicText(document.getElementById(id))).filter(Boolean)
        .join(' ') ||
      (labels?.length
        ? Array.from(labels)
            .map(publicText).filter(Boolean)
            .join(' ')
        : '') ||
      el.getAttribute('placeholder') ||
      (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && el.value) ||
      el.getAttribute('title') ||
      ((el.matches('button,a,summary') ||
        (el.matches(controlsSelector) && el.matches('[role]:not([role="textbox"]):not([contenteditable])')) ||
        customControl(el))
        && !el.querySelector(privateSelector) ? el.innerText : '') ||
      el.getAttribute('name') ||
      el.id ||
      el.tagName.toLowerCase()
    );
  }
  const isPrivate = (el: HTMLElement) => protectedField(el, fieldLabel);
  const privacy = scanPrivacy(els, isPrivate);
  const { safe } = privacy;
  const layout = viewport(privacy);
  const { visibleBox } = layout;
  const doc = document.scrollingElement ?? root;
  function scrollLabel(el: HTMLElement) {
    return trim(safe(el.getAttribute('aria-label') || el.getAttribute('role') || el.localName), 80);
  }
  function scrollBox(el: HTMLElement) {
    if (el === doc || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight ||
        !/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY) ||
        el.closest('iframe,object,embed,[contenteditable],textarea,select') || isPrivate(el) || !visible(el)) return;
    const box = visibleBox(el);
    if (box && [0.5, 0.15, 0.85].some(f =>
        el.contains(document.elementFromPoint(box.x + box.w / 2, box.y + box.h * f)))) return box;
  }
  const rowContext = describeRows(layout, isPrivate, customControl, safe, observing);
  function sig(el: HTMLElement) {
    const row = el.closest('tr,[role="row"],li,article,[data-id],[data-key]');
    return JSON.stringify([
      el.tagName,
      el.matches(controlsSelector) ? role(el) : customControl(el),
      el.getAttribute('type'),
      el.id,
      el.getAttribute('name'),
      el.getAttribute('href'),
      fieldLabel(el),
      row?.id,
      row?.getAttribute('data-id'),
      row?.getAttribute('data-key'),
      rowContext(el),
      trim(row?.textContent || '', 320),
    ]);
  }
  function role(el: HTMLElement) {
    if (!el.matches(controlsSelector) && customControl(el)) return 'clickable';
    return (
      el.getAttribute('role') ||
      { A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox', CANVAS: 'canvas' }[
        el.tagName
      ] ||
      (el instanceof HTMLInputElement
        ? el.type
        : el.isContentEditable
          ? 'textbox'
          : el.tagName.toLowerCase())
    );
  }
  function entryFor(el: HTMLElement) {
    const signature = sig(el);
    let entry = state.byNode.get(el);
    if (!entry || entry.signature !== signature) {
      entry = { ref: newHandle('r'), signature, node: el };
      state.byNode.set(el, entry);
    }
    return entry;
  }

  return {
    state, root, doc, els, ...layout, ...privacy,
    customControl, clickControl, fieldLabel, isPrivate, scrollBox, scrollLabel, rowContext, sig, role, entryFor,
  };
}
