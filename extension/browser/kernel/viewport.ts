import type { redactValues } from './privacy';

export function visible(el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    style.display !== 'none' &&
    style.visibility === 'visible' &&
    el.checkVisibility({ checkOpacity: true }) &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]')
  );
}

export function maxScroll(el: Element) { return Math.max(0, el.scrollHeight - el.clientHeight); }

// The clipping cache is valid for one synchronous read of the current layout.
export function viewport({ safe, masked, display }: ReturnType<typeof redactValues>) {
  const root = document.documentElement;
  const width = window.innerWidth,
    height = window.innerHeight;
  // A row can be on screen in window coordinates yet be clipped by a
  // scroller. Reuse each ancestor clip during this synchronous observation.
  type Clip = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
  const viewportClip = { left: 0, top: 0, right: width, bottom: height };
  const clips = new WeakMap<Element, Clip>();
  function clipFor(parent: Element | null): Clip {
    if (!parent || parent === root) return viewportClip;
    const existing = clips.get(parent);
    if (existing) return existing;
    const outer = clipFor(parent.parentElement);
    const style = getComputedStyle(parent);
    const x = style.overflowX !== 'visible', y = style.overflowY !== 'visible';
    let result = outer;
    if ((x || y) && parent !== document.scrollingElement && style.display !== 'contents') {
      const rect = parent.getBoundingClientRect();
      const left = rect.left + parent.clientLeft, top = rect.top + parent.clientTop;
      result = {
        left: x ? Math.max(outer.left, left) : outer.left,
        right: x ? Math.min(outer.right, left + parent.clientWidth) : outer.right,
        top: y ? Math.max(outer.top, top) : outer.top,
        bottom: y ? Math.min(outer.bottom, top + parent.clientHeight) : outer.bottom,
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
    return intersection(el.getBoundingClientRect(), clipFor(el.parentElement));
  }
  // A single wrapped text node (for example a log or <pre>) can span many
  // scroll positions. Locate the first and last visible line by DOM offsets.
  function visibleText(node: Text) {
    const clip = clipFor(node.parentElement);
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects());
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
        const box = range.getBoundingClientRect();
        if (start ? box.bottom <= clip.top : box.top < clip.bottom) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
    return display(masked(raw).slice(boundary(true), boundary(false)));
  }
  function inViewport(el: HTMLElement) {
    return visible(el) && !!visibleBox(el);
  }
  function centerReceivesPointer(el: HTMLElement) {
    const box = visibleBox(el);
    return !!box && el.contains(document.elementFromPoint(box.x + box.w / 2, box.y + box.h / 2));
  }
  // Screenshot privacy is deliberately broader than interaction clipping.
  const onScreen = (el: HTMLElement) => visible(el) && !!intersection(el.getBoundingClientRect(), viewportClip);
  return { width, height, visibleText, visibleBox, inViewport, centerReceivesPointer, onScreen };
}
