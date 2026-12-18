import type { Control, PageObservation, ScrollArea, ScrollReceipt } from '../page';
import type { Args } from '../tools';
import { disabled, trim, type PageView } from './dom';
import { isEditor, protectedTail, readValue } from './edit';
import { privateSelector } from './privacy';
import { fail, newHandle, nodeLimit, refAttr, stateHolder, type RefEntry } from './state';
import { maxScroll } from './viewport';

function collectControls(view: PageView) {
  const {
    root, state, doc, els, width, height, safe, role, fieldLabel, rowContext, centerReceivesPointer, publicUrl,
    inViewport, customControl, isPrivate, scrollBox, scrollLabel, entryFor,
  } = view;
  // Bound option lists at capture, so a dense form cannot crowd out the page.
  let optionBudget = 12000;
  function control(el: HTMLElement, ref: string): Control {
    const item: Control = {
      ref,
      role: safe(role(el)),
      label: trim(safe(fieldLabel(el)), 160),
      disabled: disabled(el),
    };
    const hint = rowContext(el)?.hint;
    if (hint) item.rowHint = hint;
    for (const state of ['checked', 'pressed'] as const) {
      const value = el.getAttribute('aria-' + state);
      if (value === 'true' || value === 'false' || value === 'mixed')
        item[state] = value === 'mixed' ? value : value === 'true';
    }
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio'))
      item.checked = el.type === 'checkbox' && el.indeterminate ? 'mixed' : el.checked;
    if (el.hasAttribute('aria-selected')) item.selected = el.getAttribute('aria-selected') === 'true';
    if (el.hasAttribute('aria-expanded')) item.expanded = el.getAttribute('aria-expanded') === 'true';
    if (!centerReceivesPointer(el)) item.blocked = true;
    const val = readValue(el);
    if (isEditor(el)) {
      item.richText = true;
      if (protectedTail(el)) item.protectedTail = true;
      item.value = safe(val ?? '').slice(0, 320);
    } else if (val !== undefined) item.value = trim(safe(val), 320);
    if (el instanceof HTMLAnchorElement && el.hasAttribute('href')) item.href = publicUrl(el.href);
    if (el instanceof HTMLSelectElement) {
      // A selection outside the first 40 options is still visible in the collapsed control.
      item.options = [];
      const selected = Array.from(el.selectedOptions).slice(0, 40);
      const options = new Set([...Array.from(el.options).slice(0, 40), ...selected]);
      for (const o of options) {
        if (!o.selected && optionBudget <= 0) continue;
        const value = trim(safe(o.value), 120), label = trim(safe(o.text), 120);
        optionBudget -= value.length + label.length + 30;
        item.options.push({ value, label, ...(o.selected && { selected: true }) });
      }
    }
    return item;
  }

  const controls: Control[] = [],
    next = new Map<string, RefEntry>();
  let truncated = false;
  const areas = new Map<string, HTMLElement>();
  const areaByNode = new Map<HTMLElement, ScrollArea>();
  const scrollAreas: ScrollArea[] = [{
    target: 'document', label: '整页', top: scrollY, max: maxScroll(doc), height: doc.clientHeight,
    rect: { x: 0, y: 0, w: width, h: height },
  }];
  // Native controls have priority. Bound the extra work on dense, virtualized pages.
  const candidates = [...els];
  const nodes = (document.body || root).getElementsByTagName('*');
  for (let i = 0; i < Math.min(nodes.length, nodeLimit); i++) {
    const el = nodes[i];
    if (!(el instanceof HTMLElement)) continue;
    if (customControl(el) && inViewport(el) && centerReceivesPointer(el)) candidates.push(el);
    const box = scrollBox(el);
    if (!box) continue;
    if (areas.size >= 20) { truncated = true; continue; }
    let target = state.areaIds.get(el);
    if (!target) {
      target = newHandle('s');
      state.areaIds.set(el, target);
    }
    const area: ScrollArea = {
      target, label: scrollLabel(el),
      top: el.scrollTop, max: maxScroll(el), height: el.clientHeight, rect: box,
    };
    areas.set(target, el);
    areaByNode.set(el, area);
    scrollAreas.push(area);
  }
  if (nodes.length > nodeLimit) truncated = true;
  for (const el of candidates) {
    if (!inViewport(el) || isPrivate(el)) continue;
    if (controls.length >= 110) {
      truncated = true;
      break;
    }
    const entry = entryFor(el);
    if (el.getAttribute(refAttr) !== entry.ref) el.setAttribute(refAttr, entry.ref);
    next.set(entry.ref, entry);
    const item = control(el, entry.ref);
    if (el instanceof HTMLSelectElement && el.options.length > (item.options?.length ?? 0)) truncated = true;
    controls.push(item);
  }
  // Keep the pre-edit snapshot in the isolated world only, after assigning child refs.
  for (const entry of next.values())
    if (isEditor(entry.node)) entry.editorHtml = entry.node.innerHTML;
  return { controls, next, areas, scrollAreas, areaByNode, truncated };
}

function collectText(view: PageView, { controls, next, areaByNode }: ReturnType<typeof collectControls>) {
  const { root, width, height, visibleText, inViewport } = view;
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
  const walker = document.createTreeWalker(
    document.body || root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        const el = node as HTMLElement;
        if (
          el.matches(
            'script,style,noscript,template,textarea,[contenteditable],select,option,[hidden],[aria-hidden="true"]',
          ) ||
          el.matches(privateSelector)
        )
          return NodeFilter.FILTER_REJECT;
        const rect = el.getBoundingClientRect();
        if (
          rect.height &&
          rect.width &&
          (rect.bottom <= 0 || rect.top >= height || rect.left >= width || rect.right <= 0)
        )
          return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_SKIP;
      },
    },
  );
  let units = 0;
  while (walker.nextNode()) {
    if (units >= 6000) {
      truncated = true;
      break;
    }
    const node = walker.currentNode,
      p = node.parentElement;
    if (
      !p ||
      !node.textContent?.trim() ||
      p.closest('script,style,noscript,template,textarea,[contenteditable],select,option') ||
      p.closest(privateSelector) ||
      !inViewport(p)
    )
      continue;
    const text = trim(visibleText(node as Text), Math.min(500, 6000 - units));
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

export function observePage(view: PageView): PageObservation {
  const { state, width, height, safe, publicUrl } = view;
  const result = collectControls(view);
  const content = collectText(view, result);
  // Publish a matching set of controls and scroll areas only after the full read succeeds.
  state.refs = result.next;
  state.areas = result.areas;
  // Include same-document routes without exposing URL fragments or private query parameters.
  if (state.observedUrl !== location.href) {
    state.observedUrl = location.href;
    state.pageVisit++;
  }
  return {
    pageVisit: state.pageVisit,
    scrollY,
    scrollAreas: result.scrollAreas,
    origin: location.origin,
    url: publicUrl(location.href),
    title: trim(safe(document.title), 180),
    text: content.text,
    controls: result.controls,
    rows: content.rows,
    viewport: { width, height },
    truncated: result.truncated || content.truncated,
  };
}

export async function scrollPage(view: PageView, args: Args, execute: boolean) {
  const { state, doc, scrollBox, scrollLabel } = view;
  const target = String(args.target);
  const area = target === 'document' ? undefined : state.areas.get(target);
  if (target !== 'document' && (!area?.isConnected || !scrollBox(area)))
    return fail('needs_observation', '滚动区域已变化、被遮挡或不可用，请重新观察 scrollAreas');
  if (!execute) return { confirmation: null };
  const position = () => area ? area.scrollTop : window.scrollY;
  const label = area ? scrollLabel(area) : '整页';
  const before = position();
  (area ?? window).scrollBy({ top: Number(args.delta), behavior: 'instant' });
  // Virtual lists commonly render in the scroll listener or the next frame.
  // A background tab can suspend animation frames entirely.
  await new Promise<void>(resolve => {
    const timeout = setTimeout(resolve, 120);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timeout); resolve(); }));
  });
  if (stateHolder.__tabPilotBrowser !== state || (area && !area.isConnected))
    return fail('needs_observation', '滚动后区域已替换，请重新观察');
  const after = position(), max = maxScroll(area ?? doc);
  const data: ScrollReceipt = { target, label, kind: area ? 'element' : 'document', before, after, moved: after - before, max,
    atTop: after <= 0, atBottom: after >= max - 0.5 };
  return data;
}
