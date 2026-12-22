import type { redactValues } from './privacy';
import { composedClosest, composedParent, frameTransform, receivesPointer } from './tree';

export function visible(el: HTMLElement) {
  if (el.ownerDocument !== document) {
    const frame = el.ownerDocument.defaultView?.frameElement as HTMLElement | null;
    if (!frame || !visible(frame)) return false;
  }
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    style.display !== 'none' &&
    style.visibility === 'visible' &&
    el.checkVisibility({ checkOpacity: true }) &&
    !composedClosest(el, '[hidden],[inert],[aria-hidden="true"]')
  );
}

export function maxScroll(el: Element) { return Math.max(0, el.scrollHeight - el.clientHeight); }

// Chrome exposes negative scrollLeft in RTL. Report physical distance from the
// left edge in both directions so a positive delta always means right.
export function horizontalScroll(el: Element) {
  const width = el.clientWidth;
  const maxLeft = Math.max(0, el.scrollWidth - width);
  const offset = maxLeft && getComputedStyle(el).direction === 'rtl' ? maxLeft : 0;
  return { width, maxLeft, left: el.scrollLeft + offset };
}

// The clipping cache is valid for one synchronous read of the current layout.
export function viewport({ safe, masked, display }: ReturnType<typeof redactValues>) {
  const width = window.innerWidth,
    height = window.innerHeight;
  // A row can be on screen in window coordinates yet be clipped by a
  // scroller. Reuse each ancestor clip during this synchronous observation.
  type Clip = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
  const viewportClip = { left: 0, top: 0, right: width, bottom: height };
  type Space = { x: number; y: number; sx: number; sy: number };
  const spaces = new Map<Document, Space>([[document, { x: 0, y: 0, sx: 1, sy: 1 }]]);
  function space(doc: Document): Space {
    const known = spaces.get(doc);
    if (known) return known;
    const frame = doc.defaultView?.frameElement as HTMLElement | null;
    if (!frame) return { x: 0, y: 0, sx: 0, sy: 0 };
    const parent = space(frame.ownerDocument), local = frameTransform(frame);
    const result = {
      x: parent.x + local.x * parent.sx, y: parent.y + local.y * parent.sy,
      sx: parent.sx * local.sx, sy: parent.sy * local.sy,
    };
    spaces.set(doc, result);
    return result;
  }
  function project(doc: Document, r: DOMRect) {
    if (doc === document) return r;
    const { x, y, sx, sy } = space(doc);
    return new DOMRect(x + r.left * sx, y + r.top * sy, r.width * sx, r.height * sy);
  }
  function bounds(el: Element) {
    const doc = el.ownerDocument;
    if (doc !== document && doc.scrollingElement === el)
      return project(doc, new DOMRect(0, 0, el.clientWidth, el.clientHeight));
    return project(doc, el.getBoundingClientRect());
  }
  const clips = new WeakMap<Element, Clip>();
  function clipFor(parent: Element | null): Clip {
    if (!parent || parent === document.documentElement) return viewportClip;
    const existing = clips.get(parent);
    if (existing) return existing;
    const outer = clipFor(parent.assignedSlot ?? composedParent(parent));
    const style = getComputedStyle(parent);
    const doc = parent.ownerDocument;
    const frameViewport = doc !== document && parent === doc.documentElement;
    const x = frameViewport || style.overflowX !== 'visible';
    const y = frameViewport || style.overflowY !== 'visible';
    let result = outer;
    if (frameViewport || ((x || y) && parent !== doc.scrollingElement && style.display !== 'contents')) {
      const rect = bounds(parent);
      const { sx, sy } = space(doc);
      const left = frameViewport ? space(doc).x : rect.left + parent.clientLeft * sx;
      const top = frameViewport ? space(doc).y : rect.top + parent.clientTop * sy;
      const w = frameViewport ? doc.defaultView!.innerWidth : parent.clientWidth;
      const h = frameViewport ? doc.defaultView!.innerHeight : parent.clientHeight;
      result = {
        left: x ? Math.max(outer.left, left) : outer.left,
        right: x ? Math.min(outer.right, left + w * sx) : outer.right,
        top: y ? Math.max(outer.top, top) : outer.top,
        bottom: y ? Math.min(outer.bottom, top + h * sy) : outer.bottom,
      };
    }
    clips.set(parent, result);
    return result;
  }
  function intersection(r: Clip, clip: Clip) {
    const x = Math.max(r.left, clip.left), y = Math.max(r.top, clip.top);
    const w = Math.min(r.right, clip.right) - x, h = Math.min(r.bottom, clip.bottom) - y;
    if (w > 0 && h > 0) return { x, y, w, h };
  }
  function visibleBox(el: HTMLElement) {
    return intersection(bounds(el), clipFor(el.assignedSlot ?? composedParent(el)));
  }
  // A single wrapped text node (for example a log or <pre>) can span many
  // scroll positions. Locate the first and last visible line by DOM offsets.
  function visibleText(node: Text) {
    const clip = clipFor(node.assignedSlot ?? composedParent(node));
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects(), r => project(node.ownerDocument, r));
    if (!rects.some(r => intersection(r, clip))) return '';
    const raw = node.data;
    if (rects.length === 1 || rects.every(r => r.bottom > clip.top && r.top < clip.bottom))
      return safe(raw);
    function boundary(start: boolean) {
      let lo = 0, hi = raw.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        range.selectNodeContents(node);
        if (start) range.setEnd(node, mid + 1);
        else range.setStart(node, mid);
        const box = project(node.ownerDocument, range.getBoundingClientRect());
        if (start ? box.bottom <= clip.top : box.top < clip.bottom) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
    return display(masked(raw).slice(boundary(true), boundary(false)));
  }
  function rangeInViewport(range: Range) {
    const node = range.startContainer;
    const clip = clipFor(composedParent(node));
    return Array.from(range.getClientRects()).some(r => intersection(project(node.ownerDocument!, r), clip));
  }
  function inViewport(el: HTMLElement) {
    return visible(el) && !!visibleBox(el);
  }
  function centerReceivesPointer(el: HTMLElement) {
    const box = visibleBox(el);
    return !!box && receivesPointer(el, box.x + box.w / 2, box.y + box.h / 2);
  }
  // Screenshot privacy is deliberately broader than interaction clipping.
  const onScreen = (el: HTMLElement) => !!intersection(bounds(el), viewportClip);
  return { width, height, bounds, visibleText, rangeInViewport, visibleBox, inViewport, centerReceivesPointer, onScreen };
}
