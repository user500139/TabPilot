import type { PageState } from './state';

type Scope = Document | ShadowRoot;

// Every frame has its own DOM constructors. A parent realm instanceof check
// alone would lose input values, disabled states and submission guards.
export function isElement<T extends Element>(node: unknown, ctor: { new(): T }): node is T {
  if (node instanceof ctor) return true;
  const realm = (node as Node | null)?.ownerDocument?.defaultView;
  if (!realm || realm === window) return false;
  const local = realm[ctor.name as keyof typeof realm];
  return typeof local === 'function' && node instanceof local;
}

export function frameDocument(el: Element): Document | undefined {
  if (el.localName !== 'iframe' && el.localName !== 'frame') return;
  try {
    const child = (el as HTMLIFrameElement).contentDocument;
    // Validate the effective origin, including sandboxed and inherited about:srcdoc documents.
    if (child?.documentElement && child.defaultView?.origin === location.origin) return child;
  } catch { /* An inaccessible or navigating frame remains an opaque region. */ }
}

// We can map translations and positive axis-aligned scales exactly. A
// rotated, mirrored or perspective frame needs a full affine transform, so
// mask that frame and never infer a hit from its bounding rectangle.
export function canMapFrame(frame: Element) {
  for (let node: Element | null = frame; node; node = node.assignedSlot ?? composedParent(node)) {
    const style = getComputedStyle(node);
    if (style.rotate !== 'none' || style.perspective !== 'none' || style.scale.includes('-')) return false;
    if (style.transform === 'none') continue;
    const matrix = new DOMMatrixReadOnly(style.transform);
    if (!matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0) return false;
  }
  return true;
}

export function composedParent(node: Node): HTMLElement | null {
  if (node.parentElement) return node.parentElement;
  const parent = node.parentNode;
  if (parent?.nodeType === Node.DOCUMENT_FRAGMENT_NODE) return (parent as ShadowRoot).host as HTMLElement || null;
  if (parent?.nodeType === Node.DOCUMENT_NODE)
    return ((parent as Document).defaultView?.frameElement as HTMLElement | null) ?? null;
  return null;
}

// Match the element and the enclosing shadow hosts / iframe elements.
export function composedClosest(el: Element, selector: string) {
  for (let current: Element | null = el; current;) {
    const match = current.closest(selector);
    if (match) return match;
    const root = current.getRootNode() as Scope;
    current = root.nodeType === Node.DOCUMENT_FRAGMENT_NODE
      ? (root as ShadowRoot).host
      : (root as Document).defaultView?.frameElement ?? null;
  }
  return null;
}

export function activeElement(doc: Document = document): Element | null {
  let el = doc.activeElement;
  while (el) {
    const inner = el.shadowRoot?.activeElement || frameDocument(el)?.activeElement;
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

export function deepTarget(event: Event): EventTarget | null {
  return event.composedPath()[0] ?? event.target;
}

export function deepSelection(el: Element) {
  const root = el.getRootNode() as Scope & { getSelection?(): Selection | null };
  return root.getSelection?.() ?? el.ownerDocument.getSelection();
}

export function frameTransform(frame: HTMLElement) {
  const r = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  const sx = r.width / frame.offsetWidth || 1, sy = r.height / frame.offsetHeight || 1;
  return {
    x: r.x + (frame.clientLeft + (parseFloat(style.paddingLeft) || 0)) * sx,
    y: r.y + (frame.clientTop + (parseFloat(style.paddingTop) || 0)) * sy,
    sx, sy,
  };
}

export function deepHit(x: number, y: number): Element | null {
  let scope: Scope = document;
  const visited = new Set<Scope>();
  while (!visited.has(scope)) {
    visited.add(scope);
    const hit: Element | null = scope.elementFromPoint(x, y);
    if (!hit) return null;
    if (hit.shadowRoot && !visited.has(hit.shadowRoot)) {
      scope = hit.shadowRoot;
      continue;
    }
    const child = frameDocument(hit);
    if (!child || !canMapFrame(hit)) return hit;
    const transform = frameTransform(hit as HTMLElement);
    x = (x - transform.x) / transform.sx;
    y = (y - transform.y) / transform.sy;
    scope = child;
  }
  return null;
}

export function receivesPointer(el: Element, x: number, y: number) {
  for (let hit = deepHit(x, y); hit; hit = composedParent(hit))
    if (el === hit || el.contains(hit)) return true;
  return false;
}

// Descend through discoverable roots only. Never inject into a child frame,
// access closed shadow state or trust an origin/URL claimed by a page.
export function pageTree(state: PageState) {
  const roots: Scope[] = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      const nested = el.shadowRoot || frameDocument(el);
      if (!nested) continue;
      roots.push(nested);
      state.watch(nested);
    }
  }
  function queryAll<T extends Element>(selector: string) {
    return roots.flatMap(root => Array.from(root.querySelectorAll<T>(selector)));
  }
  return { roots, queryAll };
}
