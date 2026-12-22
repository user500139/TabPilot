import type { Args } from '../tools';
import { disabled, type PageView } from './dom';
import { readValue } from './edit';
import { rememberOption } from './fields';
import { privateSelector } from './privacy';
import { fail, newHandle, refAttr } from './state';
import { composedClosest, composedParent, isElement } from './tree';
import { viewport, visible } from './viewport';

const skip = 'script,style,noscript,template,textarea,[contenteditable],select,option,[hidden],[aria-hidden="true"],' + privateSelector;

// Both normal observation and range reads must redact the complete source before clipping it.
export function* textNodes(view: PageView, viewportOnly: boolean) {
  for (const scope of view.roots) {
    const start = (scope as Document).body || scope;
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        const el = node as HTMLElement;
        if (el.matches(skip)) return NodeFilter.FILTER_REJECT;
        if (viewportOnly) {
          const rect = view.bounds(el);
          if (rect.height && rect.width &&
              (rect.bottom <= 0 || rect.top >= view.height || rect.left >= view.width || rect.right <= 0))
            return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const p = composedParent(node);
      if (!p || !node.data.trim() || composedClosest(p, skip) ||
          !(viewportOnly ? view.inViewport(p) : visible(p))) continue;
      const value = (viewportOnly ? view.visibleText(node) : view.safe(node.data)).replace(/\s+/g, ' ').trim();
      if (value) yield { node, p, value };
    }
  }
}

export function findInPage(view: PageView, args: Args) {
  const role = String(args.role).trim().toLowerCase();
  const query = String(args.query).trim().toLowerCase();
  const offset = Number(args.offset);
  const handles: NonNullable<typeof view.state.matches> = new Map();
  view.state.matches = handles;
  const matches: { match: string; role: string; preview: string; inViewport: boolean; ref?: string }[] = [];
  let total = 0;
  function add(el: HTMLElement, kind: string, value: string, text?: Text) {
    const at = value.toLowerCase().indexOf(query);
    if (at < 0 || total++ < offset || matches.length >= 30) return;
    const match = newHandle('m');
    const entry = view.state.byNode.get(el);
    const ref = entry && view.state.refs.has(entry.ref) && view.sig(el) === entry.signature ? entry.ref : undefined;
    // Masking preserves UTF-16 offsets. Keep the Range in the isolated world
    // so locating a line in a long log never inserts a marker into the page.
    const start = text && query ? view.masked(text.data).toLowerCase().indexOf(query) : -1;
    const range = text && start >= 0 && start + query.length <= text.length
      ? text.ownerDocument.createRange() : undefined;
    if (range && text) {
      range.setStart(text, start);
      range.setEnd(text, start + query.length);
    }
    handles.set(match, { node: el, signature: view.sig(el), text, raw: text?.data, range });
    matches.push({ match, role: kind, preview: value.slice(Math.max(0, at - 60), at + 160),
      inViewport: range ? view.rangeInViewport(range) : view.inViewport(el), ...(ref && { ref }) });
  }
  if (role !== 'content') {
    const seen = new Set(view.els);
    for (const el of view.queryAll<HTMLElement>('*'))
      if (isElement(el, HTMLElement) && !seen.has(el) && view.customControl(el)) seen.add(el);
    for (const el of seen) {
      const kind = view.role(el);
      if ((role && role !== 'control' && role !== kind.toLowerCase()) || !visible(el)) continue;
      add(el, kind, view.safe(view.fieldLabel(el)));
    }
  }
  if (!role || role === 'content')
    for (const { node, p, value } of textNodes(view, false)) add(p, 'content', value, node);
  return { matches, ...range(offset, matches.length, total) };
}

function matchFor(view: PageView, id: string) {
  const hit = view.state.matches?.get(id);
  if (!hit || !hit.node.isConnected || !view.roots.includes(hit.node.getRootNode() as Document | ShadowRoot) ||
      !visible(hit.node) || view.sig(hit.node) !== hit.signature ||
      (hit.text && (composedParent(hit.text) !== hit.node || hit.text.data !== hit.raw || composedClosest(hit.node, skip))))
    fail('needs_observation', '定位结果已变化，请重新查找');
  return hit;
}

export function reveal(view: PageView, args: Args, execute: boolean) {
  const hit = matchFor(view, String(args.match));
  if (!execute) return { confirmation: null };
  hit.node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (hit.range) {
    // scrollIntoView centers the whole element. Its matching line may still
    // be clipped by a nested scroller or by the owner document.
    const doc = hit.node.ownerDocument;
    const win = doc.defaultView!;
    for (let parent: HTMLElement | null = hit.node; parent?.ownerDocument === doc; parent = composedParent(parent)) {
      const rect = hit.range.getClientRects()[0];
      if (!rect) break;
      const root = parent === doc.scrollingElement;
      const box = parent.getBoundingClientRect();
      const cx = root ? win.innerWidth / 2 : box.left + parent.clientWidth / 2;
      const cy = root ? win.innerHeight / 2 : box.top + parent.clientHeight / 2;
      const left = rect.left + rect.width / 2 - cx, top = rect.top + rect.height / 2 - cy;
      if (root) { win.scrollBy({ left, top, behavior: 'instant' }); break; }
      if (parent.scrollHeight > parent.clientHeight || parent.scrollWidth > parent.clientWidth)
        parent.scrollBy({ left, top, behavior: 'instant' });
    }
  }
  view.state.preferred = hit.text ? view.clickControl(hit.node) : hit.node;
  const fresh = viewport(view);
  return { dispatched: true, inViewport: hit.range ? fresh.rangeInViewport(hit.range) : fresh.inViewport(hit.node) };
}

function range(offset: number, count: number, total: number) {
  return { offset, total, nextOffset: offset + count < total ? offset + count : null };
}

export function readRange(view: PageView, args: Args) {
  const offset = Number(args.offset), source = String(args.source);
  const slice = (value: string) => {
    const text = value.slice(offset, offset + 4000);
    return { text, ...range(offset, text.length, value.length) };
  };
  if (args.kind === 'page') {
    let total = 0, text = '';
    for (const { value } of textNodes(view, true)) {
      const part = (total ? '\n' : '') + value;
      if (total + part.length > offset && text.length < 4000)
        text += part.slice(Math.max(0, offset - total), offset + 4000 - total);
      total += part.length;
    }
    return { text, ...range(offset, text.length, total) };
  }
  if (args.kind === 'match') {
    const hit = matchFor(view, source);
    return slice(view.safe(hit.text?.data ?? view.fieldLabel(hit.node)));
  }
  const entry = view.state.refs.get(source);
  if (!entry || !entry.node.isConnected || entry.signature !== view.sig(entry.node) ||
      entry.node.getAttribute(refAttr) !== source || !view.inViewport(entry.node))
    fail('needs_observation', '请使用当前可见的控件引用');
  const el = entry.node;
  if (view.isPrivate(el)) fail('privacy', '受保护的控件不提供原文');
  if (args.kind === 'label') return slice(view.safe(view.fieldLabel(el)));
  if (args.kind === 'value') {
    const value = readValue(el);
    if (value === undefined) fail('invalid', '控件没有可读值');
    return slice(view.safe(value));
  }
  if (args.kind !== 'options' || !isElement(el, HTMLSelectElement)) fail('invalid', '请指定原生选择框');
  const options = Array.from(el.options).slice(offset, offset + 30).map(o => {
    rememberOption(entry, o);
    const label = view.safe(o.label), value = view.safe(o.value);
    return { index: String(o.index), label: label.slice(0, 200), value: value.slice(0, 200),
      selected: o.selected, disabled: disabled(o), truncated: label.length > 200 || value.length > 200 };
  });
  return { options, multiple: el.multiple, ...range(offset, options.length, el.options.length) };
}
