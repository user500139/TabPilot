import { hidden } from '../../../host/src/shared/mask';
import { inactiveNext, pagerCandidate, wrapperLabel } from './pager';
import { isPrivate as protectedField, privateSelector, scanPrivacy } from './privacy';
import { newHandle, type PageState } from './state';
import { cellSelector, rowSelector, tableLayouts, tableSelector } from './table-layout';
import { composedClosest, isElement, pageTree, receivesPointer } from './tree';
import { viewport, visible } from './viewport';

export const trim = (v: string, n: number) => v.replace(/\s+/g, ' ').trim().slice(0, n);
export const controlsSelector =
  'a[href],button,select,textarea,input:not([type="hidden"]),[contenteditable]:not([contenteditable="false"]),[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="slider"],[role="combobox"],[role="textbox"],[role="menuitem"],[role="switch"],[role="radio"],[role="option"],summary,canvas';
export const disabled = (el: HTMLElement) =>
  el.matches(':disabled') || Boolean(composedClosest(el, '[inert],[aria-disabled="true"]'));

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
  grid: ReturnType<typeof tableLayouts>,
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
    const table = source.closest<HTMLElement>(tableSelector);
    const logical = table && grid(table).rows.get(source);
    const fields = logical ? new Set(Array.from(logical.cells.values(), c => c.node))
      : source.querySelectorAll<HTMLElement>(cellSelector);
    // A reused action button may keep its own text while its identifying
    // columns are clipped to the left or span multiple physical rows.
    for (const field of fields) {
      if (field === cell || !visible(field) ||
          (inViewport(field) && !centerReceivesPointer(field)) || isPrivate(field) ||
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
  const tree = pageTree(state);
  const els = tree.queryAll<HTMLElement>(controlsSelector);
  // A pointer inherited from a parent is not another separate action.
  function customControl(el: HTMLElement) {
    if (!isElement(el, HTMLElement)) return false;
    const explicit = el.hasAttribute('onclick') || el.tabIndex >= 0 || state.listenerNodes.has(el);
    if (!explicit && (getComputedStyle(el).cursor !== 'pointer' ||
        (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer'))) return false;
    if (el.matches('html,body,script,style,template,iframe,object,embed,label,form,input,option') ||
        el.closest(controlsSelector) || el.querySelector(controlsSelector)) return false;
    return !!(el.innerText?.trim() || el.getAttribute('aria-label') || el.title);
  }
  function clickControl(hit: Element): HTMLElement | undefined {
    const native = hit.closest<HTMLElement>(controlsSelector);
    if (native) return native;
    for (let node: Element | null = hit; node; node = node.parentElement)
      if (isElement(node, HTMLElement) && customControl(node)) return node;
  }
  function fieldLabel(el: HTMLElement): string {
    if (composedClosest(el, '[data-private],[data-sensitive],[data-1p-ignore]')) return hidden;
    const labels = (el as HTMLInputElement).labels;
    const scope = el.getRootNode() as Document | ShadowRoot;
    const publicText = (node: Element | null) =>
      node && !composedClosest(node, privateSelector) && !node.querySelector(privateSelector) ? node.textContent || '' : '';
    return (
      el.getAttribute('aria-label') ||
      (el.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => publicText(scope.getElementById(id))).filter(Boolean)
        .join(' ') ||
      (labels?.length
        ? Array.from(labels)
            .map(publicText).filter(Boolean)
            .join(' ')
        : '') ||
      el.getAttribute('placeholder') ||
      (isElement(el, HTMLInputElement) && ['button', 'submit', 'reset'].includes(el.type) && el.value) ||
      el.getAttribute('title') ||
      ((el.matches('button,a,summary') ||
        (el.matches(controlsSelector) && el.matches('[role]:not([role="textbox"]):not([contenteditable])')) ||
        customControl(el) || inactiveNext(el))
        && !el.querySelector(privateSelector) ? el.innerText : '') ||
      (el.matches('input[type="image"]') && el.getAttribute('alt')) ||
      (!el.querySelector(privateSelector) && (el.querySelector('img[alt]')?.getAttribute('alt') ||
        el.querySelector('svg title')?.textContent)) ||
      wrapperLabel(el) ||
      el.getAttribute('name') ||
      el.id ||
      el.tagName.toLowerCase()
    );
  }
  const isPrivate = (el: HTMLElement) => protectedField(el, fieldLabel);
  const grid = tableLayouts();
  const privacy = scanPrivacy(els, isPrivate, grid, tree);
  const { safe } = privacy;
  const layout = viewport(privacy);
  const { visibleBox } = layout;
  const doc = document.scrollingElement ?? root;
  function scrollLabel(el: HTMLElement) {
    if (isPrivate(el)) return el.localName;
    return trim(safe(el.getAttribute('aria-label') || el.getAttribute('role') || el.localName), 80);
  }
  function scrollBox(el: HTMLElement) {
    if (el === doc || el.clientHeight <= 0 || el.clientWidth <= 0) return;
    const horizontal = el.scrollWidth > el.clientWidth;
    const vertical = el.scrollHeight > el.clientHeight;
    if (!horizontal && !vertical) return;
    const style = getComputedStyle(el);
    const scrollable = /^(auto|scroll|overlay)$/;
    const frameRoot = el.ownerDocument !== document && el === el.ownerDocument.scrollingElement;
    const x = horizontal && (frameRoot || scrollable.test(style.overflowX));
    const y = vertical && (frameRoot || scrollable.test(style.overflowY));
    if ((!x && !y) || el.closest('iframe,object,embed,[contenteditable],textarea,select') || !visible(el)) return;
    const rect = visibleBox(el);
    if (rect && [0.5, 0.15, 0.85].some(f =>
        receivesPointer(el, rect.x + rect.w / 2, rect.y + rect.h * f)))
      return { rect, x, y };
  }
  const rowContext = describeRows(layout, isPrivate, customControl, safe, observing, grid);
  function pager(el: HTMLElement, label = fieldLabel(el)) {
    return pagerCandidate(el, trim(safe(label), 160));
  }
  function sig(el: HTMLElement) {
    const row = el.closest('tr,[role="row"],li,article,[data-id],[data-key]');
    const label = fieldLabel(el);
    return JSON.stringify([
      el.tagName,
      el.matches(controlsSelector) ? role(el) : customControl(el),
      el.getAttribute('type'),
      el.id,
      el.getAttribute('name'),
      el.getAttribute('href'),
      label,
      // Keep eligibility in the signature even when only the observation's
      // projected controls can establish a complete numbered strip.
      pager(el, label),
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
      (isElement(el, HTMLInputElement)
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
    state, root, doc, els, grid, ...tree, ...layout, ...privacy,
    customControl, clickControl, fieldLabel, isPrivate, scrollBox, scrollLabel, rowContext, sig, role, entryFor, pager,
  };
}
