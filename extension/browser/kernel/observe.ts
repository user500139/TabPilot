import { isFilterRole, type Control, type PageObservation, type ScrollArea, type ScrollReceipt } from '../page';
import type { Args } from '../tools';
import { controlsSelector, disabled, trim, type PageView } from './dom';
import { isEditor, protectedTail, readValue } from './edit';
import { hidden } from '../../../host/src/shared/mask';
import { textNodes } from './reading';
import { currentOption, rememberOption, selectionChanged } from './fields';
import { activeElement, isElement } from './tree';
import { fail, newHandle, nodeLimit, refAttr, stateHolder, type RefEntry } from './state';
import { collectTables } from './tables';
import { numberedNext, pageLabel, recognizePagination } from '../pagination';
import { firstPageTarget, inactiveNext, pagerSelector } from './pager';
import { horizontalScroll, maxScroll, visible } from './viewport';
import { selectionOffsets } from './selection';
import { historyDirections } from './history';
import { observePageSize } from './page-size';

function fieldOrdinals({ els, safe, role, fieldLabel }: PageView) {
  const counts = new Map<string, number>();
  const indexes = new Map<HTMLElement, number>();
  for (const el of els) {
    const type = role(el);
    if (!isFilterRole(type)) continue;
    const key = JSON.stringify([type, trim(safe(fieldLabel(el)), 160)]);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    indexes.set(el, index);
  }
  return indexes;
}

type Candidates = Map<HTMLElement, NonNullable<ReturnType<PageView['pager']>>>;

// The capture prioritizes native controls and preferred refs. Reconstruct
// document order before checking a sequence, without changing model refs.
function observePagination(
  nodes: HTMLElement[], controls: Control[], refs: Map<string, RefEntry>,
  candidates: Candidates, verified: HTMLElement[], truncated: boolean,
): PageObservation['pagination'] {
  if (!candidates.size || verified.length > 1) return;
  const page = verified.length ? candidates.get(verified[0]!)?.page : undefined;
  const known = page ? { page } : undefined;
  if (truncated || page === 1 || (verified.length && (!page || !controls.some(c => c.pager)))) return known;
  const items = new Map(controls.map(c => [refs.get(c.ref)!.node, c]));
  const ordered: Control[] = [];
  for (const node of nodes) {
    const item = items.get(node);
    if (item) ordered.push(item);
  }
  const observation: Pick<PageObservation, 'url' | 'controls' | 'pagination'> = {
    url: location.href, controls: ordered, pagination: known,
  };
  function eligible(control: Control, members: Control[]) {
    const el = refs.get(control.ref)!.node;
    // A parent URL cannot establish the page position of an embedded document.
    if (el.ownerDocument !== document) return;
    const strip = members.map(c => refs.get(c.ref)!.node);
    let group = el.parentElement;
    for (let depth = 0; group && depth < 6; depth++, group = group.parentElement) {
      if (group.matches('html,body,form,table,[role=form],[role=grid]')) break;
      const scope = group;
      if (!strip.every(item => scope.contains(item))) continue;
      if (scope.querySelector('form,table,[aria-current=step],[role=tablist],[role=progressbar]')) return;
      return candidates.get(el);
    }
  }
  if (!verified.length) recognizePagination(observation, eligible);
  const pagination = observation.pagination;
  if (!pagination || pagination.page === 1) return pagination;
  const strip = numberedNext(observation);
  if (!strip?.control.pager || !eligible(strip.control, strip.members)) return pagination;
  const first = strip.members.find(c => pageLabel(c.label.trim()) === 1);
  if (first && !first.blocked && !first.disabled && firstPageTarget(refs.get(first.ref)!.node))
    pagination.firstRef = first.ref;
  return pagination;
}

function collectControls(view: PageView) {
  const {
    state, doc, els, width, height, safe, role, fieldLabel, rowContext, centerReceivesPointer, publicUrl,
    inViewport, customControl, isPrivate, scrollBox, scrollLabel, entryFor,
  } = view;
  // Bound option lists at capture, so a dense form cannot crowd out the page.
  let optionBudget = 12000;
  const focused = activeElement();
  const ordinals = fieldOrdinals(view);
  const pagers: Candidates = new Map();
  function inspectPager(el: HTMLElement) {
    const pager = view.pager(el);
    if (!pager || !visible(el)) return;
    pagers.set(el, pager);
    return pager;
  }

  function control(el: HTMLElement, ref: string): Control {
    const label = safe(fieldLabel(el)).replace(/\s+/g, ' ').trim();
    const item: Control = {
      ref,
      role: safe(role(el)),
      label: label.slice(0, 160),
      ...(label.length > 160 && { truncated: true, labelTruncated: true }),
      disabled: disabled(el),
    };
    if (ordinals.has(el)) item.fieldIndex = ordinals.get(el);
    const pager = pagers.get(el);
    if (pager) {
      if (pager.verified) item.pager = { page: pager.page };
      item.disabled ||= pager.disabled;
      if (!el.matches(controlsSelector)) item.role = 'clickable';
    }
    const hint = rowContext(el)?.hint;
    if (hint) item.rowHint = hint;
    for (const state of ['checked', 'pressed'] as const) {
      const value = el.getAttribute('aria-' + state);
      if (value === 'true' || value === 'false' || value === 'mixed')
        item[state] = value === 'mixed' ? value : value === 'true';
    }
    if (isElement(el, HTMLInputElement) && (el.type === 'checkbox' || el.type === 'radio'))
      item.checked = el.type === 'checkbox' && el.indeterminate ? 'mixed' : el.checked;
    if (el.hasAttribute('aria-selected')) item.selected = el.getAttribute('aria-selected') === 'true';
    if (el.hasAttribute('aria-expanded')) item.expanded = el.getAttribute('aria-expanded') === 'true';
    if (!centerReceivesPointer(el)) item.blocked = true;
    const val = readValue(el);
    if (focused === el) item.focused = true;
    if (isPrivate(el)) {
      if (val !== undefined) item.value = hidden;
      return item;
    }
    if (item.focused && val !== undefined && safe(val) === val) item.selection = selectionOffsets(el);
    if (isEditor(el)) {
      item.richText = true;
      if (protectedTail(el)) item.protectedTail = true;
    }
    if (val !== undefined) {
      const full = safe(val);
      item.value = full.slice(0, 320);
      if (full.length > 320) {
        item.valueLength = full.length;
        item.truncated = true;
      }
    }
    if (isElement(el, HTMLAnchorElement) && el.hasAttribute('href')) item.href = publicUrl(el.href);
    if (isElement(el, HTMLSelectElement)) {
      // A selection outside the first 40 options is still visible in the collapsed control.
      item.options = [];
      item.multiple = el.multiple;
      item.optionCount = el.options.length;
      const entry = entryFor(el);
      entry.options = new Map();
      const selected = Array.from(el.selectedOptions).slice(0, 40);
      if (el.selectedOptions.length > selected.length) item.selectionTruncated = true;
      const options = new Set([...Array.from(el.options).slice(0, 40), ...selected]);
      for (const o of options) {
        if (!o.selected && optionBudget <= 0) continue;
        rememberOption(entry, o);
        const v = safe(o.value), l = safe(o.label);
        const value = trim(v, 120), label = trim(l, 120);
        if (v.length > 120 || l.length > 120) item.truncated = true;
        if (o.selected && l.length > 120) item.selectionTruncated = true;
        optionBudget -= value.length + label.length + 30;
        item.options.push({ value, label, ...(disabled(o) && { disabled: true }), ...(o.selected && { selected: true }) });
      }
    }
    return item;
  }

  const controls: Control[] = [],
    next = new Map<string, RefEntry>();
  let truncated = false, controlsTruncated = false;
  const areas = new Map<string, HTMLElement>();
  const areaByNode = new Map<HTMLElement, ScrollArea>();
  const scrollAreas: ScrollArea[] = [{
    target: 'document', label: '整页', ...horizontalScroll(doc), top: scrollY, max: maxScroll(doc), height: doc.clientHeight,
    rect: { x: 0, y: 0, w: width, h: height },
  }];
  // Inspect pagination before viewport clipping, but never assign a handle
  // to an offscreen control. Retain the visible pager on dense pages.
  for (const el of els) if (isElement(el, HTMLElement) && el.matches(pagerSelector)) inspectPager(el);
  const custom: HTMLElement[] = [];
  const nodes = view.queryAll<HTMLElement>('*');
  for (let i = 0; i < Math.min(nodes.length, nodeLimit); i++) {
    const el = nodes[i];
    if (!isElement(el, HTMLElement)) continue;
    const interactive = customControl(el);
    if (interactive || (!el.matches(controlsSelector) && inactiveNext(el))) {
      const pager = inspectPager(el);
      if (inViewport(el) && (pager?.disabled || (interactive && centerReceivesPointer(el)))) custom.push(el);
    }
    const box = scrollBox(el);
    if (!box) continue;
    if (areas.size >= 20) { truncated = true; continue; }
    let target = state.areaIds.get(el);
    if (!target) {
      target = newHandle('s');
      state.areaIds.set(el, target);
    }
    const area: ScrollArea = {
      target, label: scrollLabel(el), rect: box.rect,
      ...(box.x ? horizontalScroll(el) : { left: 0, maxLeft: 0, width: el.clientWidth }),
      top: box.y ? el.scrollTop : 0, max: box.y ? maxScroll(el) : 0, height: el.clientHeight,
    };
    areas.set(target, el);
    areaByNode.set(el, area);
    scrollAreas.push(area);
  }
  if (nodes.length > nodeLimit) controlsTruncated = truncated = true;
  const verified = [...pagers.keys()].filter(el => pagers.get(el)!.verified);
  const candidates = [...verified, ...els, ...custom];
  const preferred = state.preferred;
  if (preferred && preferred.isConnected && view.inViewport(preferred) && view.roots.includes(preferred.getRootNode() as Document | ShadowRoot))
    candidates.unshift(preferred);
  else state.preferred = undefined;
  for (const el of new Set(candidates)) {
    if (!inViewport(el)) continue;
    if (controls.length >= 110) {
      controlsTruncated = truncated = true;
      break;
    }
    // A scan or retry may refresh the kernel without showing a new page to
    // the model. Never let an old handle silently acquire a different draft.
    const prior = state.byNode.get(el);
    if (prior && (isElement(el, HTMLSelectElement) ? selectionChanged(el, prior) :
        prior.observedValue !== undefined && (isElement(el, HTMLInputElement) || isElement(el, HTMLTextAreaElement)) &&
        prior.observedValue !== el.value)) {
      state.staleDrafts.add(prior.ref);
      // The set only improves the diagnostic. Older handles still fail lookup.
      if (state.staleDrafts.size > 512) state.staleDrafts.delete(state.staleDrafts.values().next().value!);
      state.byNode.delete(el);
    }
    const entry = entryFor(el);
    if (el.getAttribute(refAttr) !== entry.ref) el.setAttribute(refAttr, entry.ref);
    next.set(entry.ref, entry);
    const item = control(el, entry.ref);
    if (isElement(el, HTMLSelectElement) && el.options.length > (item.options?.length ?? 0)) item.truncated = true;
    if (item.truncated) truncated = true;
    controls.push(item);
  }
  // Keep the pre-edit snapshot in the isolated world only, after assigning child refs.
  for (const entry of next.values()) {
    if (isEditor(entry.node)) entry.editorHtml = entry.node.innerHTML;
    if (isElement(entry.node, HTMLInputElement) || isElement(entry.node, HTMLTextAreaElement))
      entry.observedValue = entry.node.value;
    if (isElement(entry.node, HTMLSelectElement) && !entry.node.multiple)
      entry.observedOption = currentOption(entry.node);
  }
  const pagination = observePagination(nodes, controls, next, pagers, verified, controlsTruncated);
  const pager = verified.length > 1 ? undefined :
    verified[0] ?? next.get(controls.find(c => c.pager)?.ref ?? '')?.node;
  if (pagination && pager)
    Object.assign(pagination, observePageSize(view, pager, controls, next));
  const offscreenPager = verified.some(el => !inViewport(el));
  return { controls, next, areas, scrollAreas, areaByNode, truncated, controlsTruncated, pagination, offscreenPager, pager };
}

function collectText(view: PageView, { controls, next, areaByNode }: ReturnType<typeof collectControls>) {
  let truncated = false;
  const lines: string[] = [];
  const rowSelector = 'li,tr,article,[role="row"],[role="listitem"]';
  const rowTexts = new Map<Element, string[]>();
  const links = new Map<Element, Control>();
  for (const c of controls) {
    if (!c.href || !c.label) continue;
    const row = next.get(c.ref)?.node.closest(rowSelector);
    if (row && !links.has(row)) links.set(row, c);
  }
  let units = 0;
  for (const { p, value } of textNodes(view, true)) {
    if (units >= 6000) { truncated = true; break; }
    const text = value.slice(0, Math.min(500, 6000 - units));
    if (value.length !== text.length) truncated = true;
    if (text) {
      if (areaByNode.size) {
        for (let el: HTMLElement | null = p; el; el = el.parentElement) {
          const area = areaByNode.get(el);
          if (!area) continue;
          if ((area.preview?.length ?? 0) < 100)
            area.preview = trim((area.preview || '') + ' ' + text, 100);
          break;
        }
      }
      lines.push(text);
      units += text.length + 1;
      const row = p.closest(rowSelector);
      if (row && links.has(row) && !p.closest('a')) {
        const chunks = rowTexts.get(row) || [];
        chunks.push(text);
        rowTexts.set(row, chunks);
      }
    }
  }
  const rows = Array.from(links).map(([row, link]) => {
    const detail = (rowTexts.get(row) || []).join(' ').trim();
    const price = /(?:[¥￥$€£]\s?[0-9][\d,.]*|[0-9][\d,.]*\s?(?:元|USD|EUR|CNY))(?![a-z])/i.exec(detail);
    return {
      label: link.label,
      value: price?.[0] || detail.replace(/^[·|,:：\s]+/, '').slice(0, 240),
      url: link.href!,
    };
  });
  return { text: lines.join('\n'), rows, truncated };
}

export function observePage(view: PageView, scanTable?: number): PageObservation {
  const { state, width, height, safe, publicUrl } = view;
  const result = collectControls(view);
  const content = collectText(view, result);
  const { tables, truncated } = collectTables(view, result.areaByNode, result.next, scanTable);
  // The rows are accounted for. Reuse dom_reveal to reach a verified footer
  // in one scroll. Keep search matches intact and never issue a click ref.
  if (state.pagerMatch) state.matches?.delete(state.pagerMatch);
  state.pagerMatch = undefined;
  const table = scanTable && tables[scanTable - 1];
  const node = result.pager;
  if (table && table.coverage?.wholeTable && table.verticalTarget === 'document' &&
      result.offscreenPager && node?.ownerDocument === document && node.getBoundingClientRect().top >= height) {
    state.pagerMatch = newHandle('m');
    (state.matches ??= new Map()).set(state.pagerMatch, { node, signature: view.sig(node) });
  }
  // Publish a matching set of controls and scroll areas only after the full read succeeds.
  state.refs = result.next;
  state.areas = result.areas;
  const dialogCount = view.queryAll<HTMLElement>('dialog[open],[role=dialog],[role=alertdialog]').filter(view.inViewport).length;
  const busy = view.queryAll<HTMLElement>('[aria-busy="true"],progress:not([value]),[role=progressbar]:not([aria-valuenow])').some(view.inViewport);
  // Visit IDs distinguish same-document routes even when URL data must be hidden.
  if (state.observedUrl !== location.href) {
    state.observedUrl = location.href;
    state.pageVisit++;
  }
  return {
    pageVisit: state.pageVisit,
    history: historyDirections(),
    ...(result.pagination && { pagination: result.pagination }),
    ...(result.offscreenPager && { offscreenPager: true }),
    ...(state.pagerMatch && { pagerMatch: state.pagerMatch }),
    scrollX: result.scrollAreas[0]!.left,
    scrollY,
    scrollAreas: result.scrollAreas,
    origin: location.origin,
    url: publicUrl(location.href),
    title: trim(safe(document.title), 180),
    text: content.text,
    ...((result.truncated || content.truncated || truncated) &&
      { textTruncated: content.truncated, controlsTruncated: result.controlsTruncated }),
    ...(dialogCount && { dialogCount }),
    ...(busy && { busy }),
    controls: result.controls,
    rows: content.rows,
    ...(tables.length && { tables }),
    viewport: { width, height },
    truncated: result.truncated || content.truncated || truncated,
  };
}

export async function scrollPage(view: PageView, args: Args, execute: boolean) {
  const { state, doc, scrollBox, scrollLabel } = view;
  const target = String(args.target);
  const area = target === 'document' ? undefined : state.areas.get(target);
  const axis = args.axis === 'x' ? 'x' : 'y';
  if (target !== 'document' && (!area?.isConnected || !scrollBox(area)?.[axis]))
    return fail('needs_observation', '滚动区域已变化、被遮挡或不可用，请重新观察 scrollAreas');
  if (!execute) return { confirmation: null };
  const horizontal = axis === 'x';
  const element = area ?? doc;
  const position = () => horizontal ? horizontalScroll(element).left : element.scrollTop;
  const label = area ? scrollLabel(area) : '整页';
  const before = position();
  (area ?? window).scrollBy({ [horizontal ? 'left' : 'top']: Number(args.delta), behavior: 'instant' });
  // Virtual lists commonly render in the scroll listener or the next frame.
  // A background tab can suspend animation frames entirely.
  await new Promise<void>(resolve => {
    const timeout = setTimeout(resolve, 120);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timeout); resolve(); }));
  });
  if (stateHolder.__tabPilotBrowser !== state || (area && !area.isConnected))
    return fail('needs_observation', '滚动后区域已替换，请重新观察');
  const after = position(), max = horizontal ? horizontalScroll(element).maxLeft : maxScroll(element);
  const data: ScrollReceipt = {
    target, label, kind: area ? 'element' : 'document', before, after, moved: after - before, max,
    ...(horizontal
      ? { axis: 'x', atLeft: after <= 0.5, atRight: after >= max - 0.5 }
      : { axis: 'y', atTop: after <= 0.5, atBottom: after >= max - 0.5 }),
  };
  return data;
}
