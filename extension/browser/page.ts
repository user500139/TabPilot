import type { Args } from './tools';

export interface Control {
  ref: string;
  role: string;
  label: string;
  rowHint?: string;
  disabled: boolean;
  blocked?: boolean;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  value?: string;
  richText?: boolean;
  protectedTail?: boolean;
  href?: string;
  options?: { value: string; label: string; selected?: boolean }[];
}
export interface ScrollArea {
  target: string;
  label: string;
  top: number;
  max: number;
  height: number;
  rect: Box;
  preview?: string;
}
export interface ScrollReceipt {
  target: string;
  label: string;
  kind: 'document' | 'element';
  before: number;
  after: number;
  moved: number;
  max: number;
  atTop: boolean;
  atBottom: boolean;
}
export interface PageObservation {
  scrollAreas?: ScrollArea[];
  pageVisit?: number;
  scrollY?: number;
  origin: string;
  url: string;
  title: string;
  text: string;
  controls: Control[];
  rows?: { label: string; value: string; url: string }[];
  viewport: { width: number; height: number };
  truncated: boolean;
}
export interface ClickTarget {
  ref: string;
  label?: string;
  role?: string;
  rowHint?: string;
  stableId?: string;
  uncertain?: boolean;
  point?: { x: number; y: number };
}
export type ClickReceipt = {
  delivery: 'matched' | 'different' | 'unverified';
  actual?: { ref?: string; label: string; role: string };
};
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Screen {
  stamp: string;
  readOnlyReason?: string;
  geometry: string;
  width: number;
  height: number;
  masks: Box[];
  crop: Box;
  controls: { ref: string; label: string; rect: Box }[];
}
type RefEntry = { node: HTMLElement; signature: string; ref: string; editorHtml?: string };
type EditGuard = 'guard_focus' | 'guard_content' | 'guard_selection'
  | 'guard_missing' | 'guard_outside' | 'guard_native';
export type EditStatus = EditGuard | 'matched' | 'format' | 'different' | 'lost'
  | 'page_cancelled' | 'restored' | 'input_unchanged' | 'no_input' | 'no_events';
export type EditPlan = { text: string; skip: boolean };
type PageState = {
  marker: string;
  refs: Map<string, RefEntry>;
  areas: Map<string, HTMLElement>;
  areaIds: WeakMap<HTMLElement, string>;
  byNode: WeakMap<HTMLElement, RefEntry>;
  listenerNodes: WeakSet<Element>;
  clickIdentities: Map<string, string>;
  // The most recent submission prepared on this document. Routing details for
  // revalidation (including hidden fields) never leave the isolated world.
  prepared?: { target: HTMLElement; submitter: HTMLElement; form: HTMLFormElement | null; snapshot: string };
  epoch: number;
  screenEpoch: number;
  observedUrl: string;
  pageVisit: number;
  dispose(): void;
  gate?: { close(): void; reason: string | null };
  clickProbe?: { close(): void; receipt: ClickReceipt };
  edit?: { close(): void; finishDispatch(): void; check(): EditStatus };
  observer: MutationObserver;
};
export type KernelReply = { ok: true; data: unknown } | { ok: false; code: string; message: string };

// Chrome serializes this function into the main frame's extension-isolated world.
export async function pageKernel(op: string, marker: string, args: Args, approved: string | null): Promise<KernelReply> {
  try {
    function fail(code: string, message: string): never {
      throw Object.assign(new Error(message), { code });
    }
    // The extension worker's 50 ms timer can be delayed beyond the entire
    // capture budget. Sample in the document and revalidate it after waiting.
    if (op === 'screen' && args.waitForSample === true)
      await new Promise(resolve => setTimeout(resolve, 50));
    const root = document.documentElement;
    const stateHolder = globalThis as typeof globalThis & { __tabPilotBrowser?: PageState };
    const docAttr = 'data-tabpilot-document';
    const refAttr = 'data-tabpilot-ref';
    if (!root || !['https:', 'http:'].includes(location.protocol))
      fail('permission', '只支持已授权的 HTTP/HTTPS 页面');
    if (args.__expectedOrigin && args.__expectedOrigin !== location.origin)
      fail('origin_changed', '页面已跨源，请重新授权');
    if (op === 'bind') {
      if (args.expectedOrigin !== location.origin) fail('origin_changed', '绑定期间页面已跨源');
      stateHolder.__tabPilotBrowser?.dispose();
      const shifted = (event: Event) => {
        if (event.target !== document && event.target !== window) {
          state.epoch++;
          state.screenEpoch++;
        }
      };
      const state: PageState = {
        marker,
        dispose() {
          state.observer.disconnect();
          state.gate?.close();
          state.clickProbe?.close();
          state.edit?.close();
          window.removeEventListener('scroll', shifted, true);
        },
        refs: new Map(),
        areas: new Map(),
        areaIds: new WeakMap(),
        byNode: new WeakMap(),
        listenerNodes: new WeakSet(),
        clickIdentities: new Map(),
        epoch: 0,
        screenEpoch: 0,
        observedUrl: location.href,
        pageVisit: 0,
        observer: new MutationObserver((mutations) => {
          const changes = mutations.filter(m => m.attributeName !== docAttr && m.attributeName !== refAttr);
          if (!changes.length) return;
          state.epoch++; // Always wake post-action observation, even for a redundant attribute write.
          // Ignore only comments and attributes written back unchanged. Comparing every
          // record also catches A -> B -> A in one batch, including transient privacy changes.
          if (changes.some(m => {
            if (m.type === 'attributes')
              return m.oldValue !== (m.target as Element).getAttributeNS(m.attributeNamespace, m.attributeName!);
            if (m.type === 'childList')
              return [...m.addedNodes, ...m.removedNodes].some(node => node.nodeType !== Node.COMMENT_NODE);
            return m.target.nodeType !== Node.COMMENT_NODE;
          })) state.screenEpoch++;
        }),
      };
      stateHolder.__tabPilotBrowser = state;
      window.addEventListener('scroll', shifted, true);
      root.setAttribute(docAttr, marker);
      state.observer.observe(root, {
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        childList: true,
        characterData: true,
      });
      return { ok: true, data: { origin: location.origin } };
    }
    const state = stateHolder.__tabPilotBrowser;
    if (!state || state.marker !== marker || root.getAttribute(docAttr) !== marker)
      return { ok: false, code: 'stale_document', message: '目标文档已变化，请重新绑定标签页' };
    if (op === 'renew') {
      // A Playwright connection can outlive a prompt. Rotate the handles even
      // when the DOM nodes are unchanged and Pi still has the previous IDs.
      state.refs.clear();
      state.areas.clear();
      state.byNode = new WeakMap();
      state.areaIds = new WeakMap();
      state.prepared = undefined;
      return { ok: true, data: true };
    }
    if (op === 'edit_status') {
      // Sample in the document, not the service worker: its timers can be
      // throttled between injections. Never repeat the actual insertion.
      const edit = state.edit;
      edit?.finishDispatch();
      const deadline = performance.now() + 1200;
      let stableSince: number | undefined;
      for (;;) {
        if (!edit || state.edit !== edit || stateHolder.__tabPilotBrowser !== state)
          return { ok: true, data: 'lost' };
        const status = edit.check();
        const now = performance.now();
        if (status === 'matched') {
          stableSince ??= now;
          if (now - stableSince >= 240) return { ok: true, data: status };
        } else {
          stableSince = undefined;
          if (status === 'lost' || status.startsWith('guard_') || now >= deadline)
            return { ok: true, data: status };
        }
        await new Promise(resolve => setTimeout(resolve, 85));
      }
    }
    if (op === 'end_edit') {
      state.edit?.close();
      return { ok: true, data: null };
    }
    const revision = [marker, state.epoch, scrollX, scrollY, innerWidth, innerHeight].join(':');
    if (op === 'read_click') {
      const receipt = state.clickProbe?.receipt ?? { delivery: 'unverified' };
      state.clickProbe?.close();
      return { ok: true, data: receipt };
    }
    if (op === 'probe_revision' && (document.body?.getElementsByTagName('*').length ?? 0) > 6000)
      fail('needs_observation', '当前页面节点过多，无法检查全部点击事件，请使用已观察到的控件或截图');
    if (op === 'revision' || op === 'probe_revision') return { ok: true, data: revision };
    if (op === 'observe' && Array.isArray(args.listenerIndices)) {
      if (args.revision !== revision) fail('needs_observation', '检查点击事件期间页面已变化，请重新观察');
      const nodes = document.body.getElementsByTagName('*');
      state.listenerNodes = new WeakSet();
      for (const i of args.listenerIndices) {
        if (Number.isSafeInteger(i) && i >= 0 && i < 6000 && nodes[i]) state.listenerNodes.add(nodes[i]!);
      }
    }
    if (op === 'clear_gate') {
      const reason = state.gate?.reason;
      state.gate?.close();
      state.clickProbe?.close();
      if (reason) fail('confirmation', reason);
      return { ok: true, data: true };
    }
    if (op === 'revoke_gate') {
      if (state.gate) state.gate.reason = '该次操作已取消';
      return { ok: true, data: true };
    }
    const trim = (v: string, n: number) => v.replace(/\s+/g, ' ').trim().slice(0, n);
    const obviousSecrets =
      /密码|验证码|密钥|秘钥|私钥|令牌|口令|证件号|银行卡|身份证|安全码|(?:api|private)[\s_-]?key|(?:access|refresh|auth)[\s_-]?token|authorization|secret|pass(word|code)?\b|one[\s-]?time|credit[\s_-]?card|card[\s_-]?(number|no)|cc[\s_-]?(num|csc)|cvv|otp|cvc/i;
    const genericSecret =
      /(?:\bBearer\s+[A-Za-z0-9._~+\/-]{8,}|\bsk-[A-Za-z0-9_-]{10,}|\bgh[pousr]_[a-zA-Z0-9]{16,}|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
    const privateSelector =
      '[data-private],[data-sensitive],[data-1p-ignore],[autocomplete^="cc-"],[autocomplete="one-time-code"],input[type="password"],input[type="file"]';
    const controlsSelector =
      'a[href],button,select,textarea,input:not([type="hidden"]),[contenteditable]:not([contenteditable="false"]),[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="slider"],[role="combobox"],[role="textbox"],[role="menuitem"],[role="switch"],[role="radio"],[role="option"],summary,canvas';
    const els = Array.from(document.querySelectorAll<HTMLElement>(controlsSelector));
    // A pointer inherited from a parent is not another separate action.
    function customControl(el: HTMLElement) {
      if (!(el instanceof HTMLElement)) return false;
      const explicit = el.hasAttribute('onclick') || el.tabIndex >= 0 || state!.listenerNodes.has(el);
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
    function isPrivate(el: HTMLElement) {
      return (
        Boolean(el.closest(privateSelector)) ||
        (el.matches('input,textarea,select,[contenteditable],[role="textbox"]') &&
          obviousSecrets.test(
            [el.id, el.getAttribute('name'), el.getAttribute('autocomplete'), fieldLabel(el)].join(' '),
          ))
      );
    }
    const privateNodes = [
      ...new Set([...document.querySelectorAll<HTMLElement>(privateSelector), ...els.filter(isPrivate)]),
    ];
    const values = new Set(privateNodes.flatMap((el) => {
      const value = (el as HTMLInputElement).value;
      return [typeof value === 'string' ? value : '', el.textContent || ''].filter(Boolean);
    }));
    // Read-only settings often render a label and a plain text value in separate
    // cells. Find values before viewport clipping so off-screen labels still
    // protect visible values and their mirrors in control labels and row hints.
    const field = /(?:(?:(?:client|app|sso|api|access|auth|refresh|session)[ _-]?)?(?:secret(?:[ _-]?key)?|token|password|passcode|authorization|cookie|(?:api|private)[ _-]?key)|密钥|秘钥|私钥|令牌|密码|口令|验证码)/i;
    const labelOnly = new RegExp('(?:^|[^a-z0-9-])' + field.source + String.raw`["']?\s*[:：=]?\s*$`, 'i');
    const inlineField = new RegExp('(' + field.source +
      String.raw`["']?[ \t]*(?:[:：=]\s*|\r?\n\s*)(?:(?:Basic|Bearer)\s+)?)(?:"([^"]+)"|'([^']+)'|([^\s"'&,，;；<>]+))`, 'gi');
    const placeholder = /^(?:[-—*•●]+|未(?:设置|配置|启用|开启)|已?(?:禁用|启用|开启|关闭|配置)|无|enabled|disabled|true|false|null|none|\[已隐藏\])$/i;
    function rememberValue(raw: string) {
      const value = raw.trim().replace(/^[:：=]\s*/, '');
      if (value && !placeholder.test(value)) values.add(value);
    }
    function rememberCell(cell: Node) {
      if (cell instanceof Element) {
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) rememberValue(walker.currentNode.textContent || '');
      } else rememberValue(cell.textContent || '');
    }
    function rememberAfter(label: Node) {
      const header = label.parentElement?.closest('th');
      const row = header?.closest('tr');
      if (header && row && !row.querySelector('td')) {
        for (const entry of header.closest('table')?.rows ?? []) {
          const cell = entry.cells[header.cellIndex];
          if (cell?.tagName === 'TD') rememberCell(cell);
        }
        return;
      }
      // Walk past wrappers and separators, but never cross a row boundary.
      const boundary = label.parentElement?.closest('tr,[role=row],li,section,form,body');
      for (let node: Node | null = label; node && node !== boundary; node = node.parentElement) {
        for (let next = node.nextSibling; next; next = next.nextSibling) {
          if (next.nodeType === Node.COMMENT_NODE) continue;
          if (next instanceof Element && next.matches('section,form,main,article,nav,table,script,style')) return;
          // A detached form label with no field must not hide the next paragraph.
          if (node instanceof HTMLLabelElement && next instanceof HTMLParagraphElement &&
              !/[:：=]\s*$/.test(node.textContent || '')) return;
          if (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement ||
              next instanceof HTMLSelectElement) {
            rememberValue(next.value);
            return;
          }
          if (!next.textContent?.replace(/[:：=\s]/g, '')) continue;
          rememberCell(next);
          return;
        }
      }
    }
    const credentials = document.createTreeWalker(document.body || root, NodeFilter.SHOW_TEXT);
    while (credentials.nextNode()) {
      const node = credentials.currentNode;
      const raw = node.textContent || '';
      if (!field.test(raw) || node.parentElement?.closest('script,style,noscript,template')) continue;
      if (labelOnly.test(raw)) rememberAfter(node);
      for (const match of raw.matchAll(inlineField)) rememberValue(match[2] || match[3] || match[4]!);
    }
    // Keep original DOM offsets until after clipping the visible part of a line.
    const hide = (value: string) => '\0'.repeat(value.length);
    const privateParam = (key: string) => obviousSecrets.test(key) || field.test(key) ||
      /^(code|sig|signature|token|auth|key|ticket|session(id)?)$/i.test(key);
    function masked(text: string) {
      let value = text.replace(inlineField, (full, prefix, quoted, single, bare) =>
        placeholder.test(quoted || single || bare) ? full : prefix + hide(full.slice(prefix.length)));
      value = value.replace(/[?&#]([^?&#=\s]+)=([^&#\s]+)/g, (full, key, raw) =>
        privateParam(key) ? full.slice(0, -raw.length) + hide(raw) : full);
      value = value.replace(genericSecret, hide);
      for (const secret of values) if (value.includes(secret)) value = value.split(secret).join(hide(secret));
      return value;
    }
    const display = (text: string) => text.replace(/\0+/g, '[已隐藏]');
    const safe = (text: string) => display(masked(text));
    function publicUrl(raw: string) {
      try {
        const url = new URL(raw, location.href);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
        url.hash = '';
        // Do not turn a credential-bearing link into a different navigable URL.
        for (const [key, value] of url.searchParams)
          if (privateParam(key) || safe(value) !== value) return '';
        const path = decodeURIComponent(url.pathname);
        return safe(path) === path && safe(url.href) === url.href ? url.href : '';
      } catch {
        return '';
      }
    }
    const width = window.innerWidth,
      height = window.innerHeight;
    function visible(el: HTMLElement) {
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
    function visibleText(node: Text, clip: Clip) {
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
    function maxScroll(el: Element) { return Math.max(0, el.scrollHeight - el.clientHeight); }
    const tableSelector = 'table,[role="grid"],[role="table"]';
    const rowSelector = 'tr,[role="row"]';
    const cellSelector = 'td,th,[role="cell"],[role="gridcell"],[role="rowheader"]';
    function rowKey(row: HTMLElement) {
      return row.getAttribute('data-row-key') ?? row.getAttribute('data-row-id') ??
        row.getAttribute('data-key') ?? row.getAttribute('data-id') ?? row.getAttribute('aria-rowindex');
    }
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
      if (op === 'observe' && rowHints.has(cell)) return rowHints.get(cell);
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
    const disabled = (el: HTMLElement) =>
      el.matches(':disabled') || Boolean(el.closest('[inert],[aria-disabled="true"]'));
    const isEditor = (el: HTMLElement) => el.isContentEditable && !el.parentElement?.isContentEditable &&
      !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement);
    // A reply editor often shares one editing host with the original message and signature.
    // Only a distinct, editable prefix may be changed. Keep the whole suffix intact.
    function protectedTail(host: HTMLElement) {
      const fixed = [
        'blockquote', 'hr', 'img', 'video', 'audio', 'iframe', 'object', 'embed', 'table',
        '[contenteditable]', 'xm-signature', 'article[data-mail-origin="true"]',
        '[data-signature]', '[data-smartmail]', '[class*="signature" i]',
        '[id*="signature" i]', '[class*="mail_quote" i]', '[id*="mail_quote" i]',
        '.gmail_quote', '.moz-cite-prefix', '#divRplyFwdMsg', '[type="cite"]', privateSelector,
      ].join(',');
      return Array.from(host.childNodes).find(node =>
        (node instanceof Element && (node.matches(fixed) || node.querySelector(fixed))) ||
        /^(?:-{2,}\s*(?:原始邮件|原邮件|original message|forwarded message)|--\s*$|On .+ wrote:)/im.test(node.textContent || ''),
      );
    }
    // Chromium represents one empty line as <div><br></div>. Counting both
    // the block boundary and its placeholder BR (innerText) adds a phantom LF.
    function editorText(host: HTMLElement, until?: ChildNode, caret?: Range) {
      let offset: number | undefined;
      function block(parent: HTMLElement, base: number): string {
        let out = '', hasLine = false, afterBlock = false;
        const space = getComputedStyle(parent).whiteSpace;
        const preserve = /^(pre|pre-wrap|break-spaces)$/.test(space);
        const format = (s: string) => preserve ? s : s.replace(space === 'pre-line' ? /[ \t]+/g : /[ \t\r\n]+/g, ' ');
        let i = 0;
        for (const node of parent.childNodes) {
          if (node === until) break;
          if (caret?.startContainer === parent && caret.startOffset === i) offset = base + out.length;
          i++;
          if (node instanceof HTMLElement) {
            const style = getComputedStyle(node);
            if (node.hidden || style.display === 'none' || style.visibility === 'hidden' ||
                node.matches('script,style,template')) continue;
            if (node.tagName === 'BR') {
              if (node.nextSibling && node.nextSibling !== until) out += '\n';
              hasLine = true;
              afterBlock = false;
              continue;
            }
            const ownLine = /^(block|list-item|flow-root|flex|grid|table.*)$/.test(style.display);
            if ((ownLine && hasLine) || afterBlock) out += '\n';
            out += block(node, base + out.length);
            afterBlock = ownLine;
            hasLine = true;
          } else if (node.nodeType === Node.TEXT_NODE) {
            const raw = node.textContent || '';
            if (!preserve && !raw.trim() && /[\r\n]/.test(raw)) continue;
            if (afterBlock) out += '\n';
            if (caret?.startContainer === node) offset = base + out.length + format(raw.slice(0, caret.startOffset)).length;
            out += format(raw);
            hasLine = true;
            afterBlock = false;
          }
        }
        if (caret?.startContainer === parent && caret.startOffset === i) offset = base + out.length;
        return out;
      }
      return { text: block(host, 0).replace(/\u00a0/g, ' '), offset };
    }
    const readValue = (el: HTMLElement) => {
      if (el instanceof HTMLInputElement)
        return el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value;
      if (isEditor(el)) return editorText(el).text;
      return undefined;
    };
    function entryFor(el: HTMLElement) {
      const signature = sig(el);
      let entry = state!.byNode.get(el);
      if (!entry || entry.signature !== signature) {
        const id = [...crypto.getRandomValues(new Uint32Array(3))].map(n => n.toString(16).padStart(8, '0')).join('');
        entry = { ref: 'r-' + id, signature, node: el };
        state!.byNode.set(el, entry);
      }
      return entry;
    }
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
    if (op === 'observe') {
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
      for (let i = 0; i < Math.min(nodes.length, 6000); i++) {
        const el = nodes[i];
        if (!(el instanceof HTMLElement)) continue;
        if (customControl(el) && inViewport(el) && centerReceivesPointer(el)) candidates.push(el);
        const box = scrollBox(el);
        if (!box) continue;
        if (areas.size >= 20) { truncated = true; continue; }
        let target = state.areaIds.get(el);
        if (!target) {
          target = 's-' + [...crypto.getRandomValues(new Uint32Array(3))].map(n => n.toString(16).padStart(8, '0')).join('');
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
      if (nodes.length > 6000) truncated = true;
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
      state.refs = next;
      state.areas = areas;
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
        const text = trim(visibleText(node as Text, clipFor(p)), Math.min(500, 6000 - units));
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
      // Include same-document routes without exposing URL fragments or private query parameters.
      if (state!.observedUrl !== location.href) {
        state!.observedUrl = location.href;
        state!.pageVisit++;
      }
      const data: PageObservation = {
        pageVisit: state!.pageVisit,
        scrollY, scrollAreas,
        origin: location.origin,
        url: publicUrl(location.href),
        title: trim(safe(document.title), 180),
        text: lines.join('\n'),
        controls,
        rows,
        viewport: { width, height },
        truncated,
      };
      return { ok: true, data };
    }
    function screenshotMasks(): Box[] | string {
      // Fixed or transformed descendants can paint outside ancestor clips.
      // Never narrow the privacy audit to the clipped text/interaction region.
      const onScreen = (el: HTMLElement) => visible(el) && !!intersection(el.getBoundingClientRect(), viewportClip);
      // Frame contents and embedded documents cannot be audited from the top document.
      if (
        Array.from(document.querySelectorAll<HTMLElement>('iframe,frame,object,embed,video')).some(onScreen)
      )
        return '视口内含无法核对敏感内容的嵌入区域';
      const masksFor = new Set(privateNodes.filter(onScreen));
      // A site can mirror a field or credential outside the input. Mask the text container as well.
      const walker = document.createTreeWalker(document.body || root, NodeFilter.SHOW_TEXT);
      let scanned = 0;
      while (walker.nextNode()) {
        if (++scanned > 50000) return '页面过大，无法完整检查截图中的敏感内容';
        const p = walker.currentNode.parentElement,
          text = walker.currentNode.textContent || '';
        if (p && !p.closest('script,style,noscript,template') && safe(text) !== text && onScreen(p))
          masksFor.add(p);
      }
      for (const e of els) {
        const value = readValue(e);
        if (value && safe(value) !== value && onScreen(e)) masksFor.add(e);
      }
      return [...masksFor].map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left - 6, y: r.top - 6, w: r.width + 12, h: r.height + 12 };
      });
    }
    function screen(): Screen {
      // Only the adapter's read operation can allow an unauditable viewport.
      // Coordinate preflight and masked screenshots still require a full scan.
      const audit = screenshotMasks();
      const readOnlyReason = typeof audit === 'string' ? audit : undefined;
      if (readOnlyReason && !(op === 'screen' && args.allowReadOnly === true))
        fail('privacy', readOnlyReason + '，已暂停遮罩截图和坐标操作');
      const masks = typeof audit === 'string' ? [] : audit;
      function bounds(el: HTMLElement) {
        const r = el.getBoundingClientRect(),
          x = Math.max(0, r.x),
          y = Math.max(0, r.y);
        return { x, y, w: Math.min(width, r.right) - x, h: Math.min(height, r.bottom) - y };
      }
      let crop = { x: 0, y: 0, w: width, h: height };
      if (args.cropRef) {
        const entry = state!.refs.get(String(args.cropRef));
        if (
          !entry ||
          !entry.node.isConnected ||
          sig(entry.node) !== entry.signature ||
          !inViewport(entry.node) ||
          isPrivate(entry.node)
        )
          fail('needs_observation', '控件引用已失效，请重新观察');
        crop = bounds(entry!.node);
      }
      const visibleRefs = [...state!.refs.values()].filter(e => inViewport(e.node) && !isPrivate(e.node));
      const controls = visibleRefs
        .filter(e => e.node.matches('canvas,[role="slider"],input[type="range"]'))
        .map((e) => ({ ref: e.ref, label: trim(safe(fieldLabel(e.node)), 160), rect: bounds(e.node) }));
      const viewport = window.visualViewport;
      if (viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop))
        fail('needs_observation', '请结束触控放大后再截图');
      // CSS layout can change without any DOM mutation. Recheck all observed targets,
      // including occlusion, both around capture and when validating the snapshot for input.
      const geometry = JSON.stringify([
        width, height, scrollX, scrollY, devicePixelRatio, viewport?.width, viewport?.height,
        visibleRefs.map(e => [e.ref, bounds(e.node), centerReceivesPointer(e.node)]),
      ]);
      return {
        width,
        height,
        readOnlyReason,
        masks,
        crop,
        controls,
        geometry,
        stamp: JSON.stringify([state!.screenEpoch, masks, geometry]),
      };
    }
    if (op === 'screen') return { ok: true, data: screen() };
    const name = String(args.action);
    if (name === 'dom_scroll') {
      const target = String(args.target);
      const area = target === 'document' ? undefined : state.areas.get(target);
      if (target !== 'document' && (!area?.isConnected || !scrollBox(area)))
        return fail('needs_observation', '滚动区域已变化、被遮挡或不可用，请重新观察 scrollAreas');
      if (op !== 'execute') return { ok: true, data: { confirmation: null } };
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
      return { ok: true, data };
    }
    if (name === 'dom_navigate') {
      let target: URL;
      try {
        target = new URL(String(args.url));
      } catch {
        return fail('invalid', '需要有效的绝对 HTTP/HTTPS 地址');
      }
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password)
        fail('permission', '仅支持普通网页链接');
      if (target.origin !== location.origin) fail('origin_changed', '请在目标网页重新发送任务');
      return { ok: true, data: { confirmation: null } };
    }
    let el: HTMLElement | undefined;
    if (args.ref) {
      const entry = state.refs.get(String(args.ref));
      if (
        !entry ||
        !entry.node.isConnected ||
        sig(entry.node) !== entry.signature ||
        entry.node.getAttribute(refAttr) !== entry.ref ||
        document.querySelectorAll('[' + refAttr + '="' + entry.ref + '"]').length !== 1
      )
        fail('needs_observation', '控件已变化，请重新观察');
      el = entry!.node;
    }
    if (args.stamp) {
      if (screen().stamp !== args.stamp) fail('needs_observation', '截图已过期，请重新截图');
      const x = Number(args.x),
        y = Number(args.y);
      const hit = document.elementFromPoint(x, y);
      if (!(hit instanceof HTMLElement) && !(hit instanceof SVGElement))
        fail('needs_observation', '坐标没有可操作目标');
      if (hit!.closest(privateSelector)) fail('privacy', '目标属于受保护内容');
      el = (clickControl(hit!) || hit) as HTMLElement;
      if (args.endX !== undefined) {
        const target = document.elementFromPoint(Number(args.endX), Number(args.endY)) as HTMLElement | null;
        if (!target || isPrivate(target)) fail('privacy', '拖动终点受保护');
      }
    }
    if (el && (isPrivate(el) || el.closest('iframe,object,embed'))) fail('privacy', '目标属于受保护内容');
    if (el && !['pw_read', 'pw_wait'].includes(name)) {
      if (disabled(el) || !visible(el)) fail('needs_observation', '控件不可用，请重新观察');
      if (!args.stamp) {
        if (!inViewport(el)) fail('needs_observation', '控件已离开视口，请重新定位');
        if (!centerReceivesPointer(el)) fail('needs_observation', '控件中心被遮挡，请检查当前弹层或截图');
      }
      if (
        el instanceof HTMLAnchorElement && el.hasAttribute('href') &&
        (name !== 'cdp_key' || args.key === 'Enter' || args.key === 'Space') &&
        (el.hasAttribute('download') ||
          (el.target && el.target.toLowerCase() !== '_self' &&
            !(el.target.toLowerCase() === '_blank' && el.origin === location.origin)) ||
          !publicUrl(el.href))
      )
        fail('unsupported_link', el.hasAttribute('download') ? '目标是下载链接，未激活'
          : !publicUrl(el.href) ? '目标链接不是可打开的普通 HTTP/HTTPS 地址，未激活'
          : '目标链接要求在其他窗口或未授权标签页中打开，未激活');
    }
    const activation = ['pw_click', 'dom_click', 'cdp_click', 'cdp_drag', 'cdp_key'].includes(name);
    let submissionKeyMaterial: string | undefined;

    // Match a command, not a word embedded in a folder, record or table value.
    // The model can additionally flag effects whose wording we don't recognize.
    function intent(raw: string, command = false): 'commit' | 'lookup' | undefined {
      const label = trim(raw.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, ''), 200);
      if (/^(搜索|查询|查找|筛选|应用筛选|过滤|排序|升序|降序|下一页|上一页|search|find|filter|apply filters?|sort|next page|previous page)$/i.test(label))
        return 'lookup';
      const compact = label.replace(/\s+/g, '').replace(/\([^)]{1,16}\)$/, '');
      const words = label.replace(/[-_]+/g, ' ');
      const action = /^(?:立即|重新|再次|批量|永久|彻底|一键|定时)?(?:提交|报名|发送|购买|支付|确认|保存|删除|注销|移除|下单|付款|结算|转账|发布|投递|退订|撤回|清空){1,2}(.*)$/.exec(compact);
      const object = action?.[1] ?? '';
      if (action && (!object || command && /^(?:(?:邮件|消息|订单|申请|表单|文件|账号|账户|内容|草稿|更改)$|所选|当前|全部|[¥$€£]?\d)/.test(object)) ||
          /^(?:confirm|submit|register|checkout|purchase|pay|send|resend|save|delete|remove|buy|publish|unsubscribe|place order|check out)\b/i.test(words) ||
          /\b(?:submit|pay|send|save|delete|remove) now$/i.test(words)) return 'commit';
    }
    function preview() {
      if (!el || !activation) return null;
      const form = (el as HTMLInputElement).form || el.closest('form');
      const enter = name === 'cdp_key' && args.key === 'Enter';
      const activate = name !== 'cdp_key' || enter || args.key === 'Space';
      const submits = (e: Element) => (e instanceof HTMLButtonElement && e.type === 'submit') ||
        (e instanceof HTMLInputElement && (e.type === 'submit' || e.type === 'image'));
      // Enter in a text field activates the form's default submitter, which
      // may be outside <form>. Use that same identity for clicks and Enter.
      const implicit = form && enter && el instanceof HTMLInputElement &&
        /^(?:text|search|email|number|tel|url|date|time|month|week|datetime-local)$/.test(el.type);
      const submitter = implicit
        ? Array.from(document.querySelectorAll<HTMLElement>('button,input')).find(e =>
            submits(e) && (e as HTMLInputElement).form === form) ?? el
        : el;
      const nativeSubmit = !!form && activate && (implicit || submits(submitter));
      const label = trim(safe(fieldLabel(submitter)), 160);
      const signals = [label, submitter.title, submitter.getAttribute('data-action') || ''];
      if (submitter.matches('button,a,[role=button],[role=menuitem],[role=tab]') && !submitter.querySelector(privateSelector))
        signals.push(submitter.innerText);
      if (submitter instanceof HTMLInputElement && /^(button|submit|image)$/.test(submitter.type))
        signals.push(submitter.value, submitter.alt);
      const command = submitter.matches('button,[role=button],[role=menuitem],input[type=button],input[type=submit]') ||
        customControl(submitter);
      const intents = signals.filter(Boolean).map(s => intent(s, command));
      const link = el instanceof HTMLAnchorElement && el.hasAttribute('href') ? el : null;
      const destination = link?.href || (nativeSubmit && submitter.hasAttribute('formaction')
        ? (submitter as HTMLButtonElement).formAction : form?.action);
      const endpoint = (nativeSubmit || link) && destination && new URL(destination, location.href);
      const destructiveRoute = endpoint && (/(?:^|\/)(?:submit|delete|send|save|remove|pay|checkout)\/?$/i.test(endpoint.pathname)
        || intent(endpoint.searchParams.get('action') || '') === 'commit');
      // A search field alone does not make every submitter a query.
      const search = intents.includes('lookup') || !!form && (implicit && submitter === el || !submitter.innerText?.trim()) &&
        (form.matches('[role=search]') || !!form.querySelector('input[type=search],[role=searchbox]'));
      // A model signal only adds risk. Navigation semantics never override a
      // submit button, an imperative verb or a destructive destination.
      const commit = args.externalEffect === true || (activate && (intents.includes('commit') ||
        !!destructiveRoute || (nativeSubmit && !search)));
      const navigation = !!link || intents.includes('lookup') ||
        (nativeSubmit && search) || el.matches('[role=tab],[role=link],summary') ||
        !!el.closest('nav,[role=navigation],[role=tablist]');
      const adjustment = name === 'cdp_drag' && el.matches('canvas,input[type="range"],[role="slider"]') ||
        name === 'cdp_key' && !activate && el.matches('input,textarea,select,[contenteditable],[role="slider"],[role="combobox"]') ||
        el.matches('input[type="checkbox"],input[type="radio"],select,[role="checkbox"]');
      const heading = '允许在 ' + location.origin + ' 执行 ' + name + '（' + trim(safe(fieldLabel(el)), 160) + '）？';
      const coordinates = args.stamp
        ? '\n坐标 ' + [args.x, args.y, args.endX, args.endY].filter(n => n !== undefined).join(', ')
        : '';
      const key = args.key ? '\n按键 ' + args.key : '';
      const title = heading + coordinates + key;
      if (!commit && !nativeSubmit && (navigation || adjustment))
        return args.confirmBeforeAction ? title : null;

      const container = el.closest('[role="form"],[role="dialog"],dialog,fieldset');
      const nearby = form
        ? [...form.elements, ...Array.from(form.querySelectorAll<HTMLElement>('[contenteditable]')).filter(isEditor)]
        : Array.from((container ?? document).querySelectorAll<HTMLElement>(controlsSelector))
            .filter(e => !!container || ((e as HTMLInputElement).form == null && inViewport(e)));
      const fields = nearby.filter(
        (e): e is HTMLElement =>
          e instanceof HTMLElement &&
          !e.matches('input[type="hidden"],button,input[type="submit"]') &&
          readValue(e) !== undefined,
      );
      if (fields.some(isPrivate)) fail('privacy', '操作涉及受保护的表单字段，请在网页中手动处理');
      if (!commit && !args.confirmBeforeAction) return null;
      const details = fields.map(f => safe(fieldLabel(f)) + ' = ' + safe(readValue(f) ?? ''));
      if (commit) {
        const row = rowContext(submitter);
        const target = publicUrl(destination || location.href);
        // A nearby search box or navigation filter belongs to a different
        // operation. Keep it in the immediate approval snapshot, not its key.
        const effectFields = form || container ? details : details.filter((_, i) => {
          const f = fields[i]!;
          return !disabled(f) && !f.matches('input[type=search],[role=searchbox]') &&
            !f.closest('nav,search,[role=navigation],[role=search]') && intent(fieldLabel(f)) !== 'lookup';
        });
        // Exclude transient DOM refs and coordinates from submission identity.
        submissionKeyMaterial = JSON.stringify({
          origin: location.origin,
          target,
          label: safe(label),
          fields: effectFields,
          ...(row && { row: row.key ?? row.hint }),
        });
        const snapshot = JSON.stringify([
          submissionKeyMaterial, location.href, destination, form?.method, form?.target,
          submitter.getAttribute('formmethod'), submitter.getAttribute('formtarget'),
          submitter.getAttribute('name'), submitter.getAttribute('value'),
          submitter.getAttribute('data-action'),
          fields.map(f => [f.getAttribute('name'), readValue(f)]),
          form && Array.from(form.elements).filter(e => e.matches('input[type=hidden]'))
            .map(e => [(e as HTMLInputElement).name, (e as HTMLInputElement).value]),
        ]);
        if (op === 'prepare') {
          state!.prepared = { target: el, submitter, form, snapshot };
        } else {
          const prior = state!.prepared;
          if (prior?.target !== el || prior.submitter !== submitter || prior.form !== form || prior.snapshot !== snapshot)
            fail('confirmation', '提交目标或内容已变化，请重新确认');
        }
        const operation = signals.find(s => s && intent(s, command) === 'commit');
        if (submitter !== el || (operation && operation !== label))
          details.unshift('提交控件 ' + trim(safe(operation || label), 160));
        if (row?.hint) details.unshift('目标行 ' + row.hint);
        if (destination && target) details.unshift('操作地址 ' + target);
      }
      const result = [title, ...details].join('\n');
      if (result.length > 12000) fail('permission', '表单内容超过确认预览长度，请手动处理');
      return result;
    }
    const confirmation = preview();
    function describeHit(node: Element, semantic: boolean) {
      if (!semantic || !(node instanceof HTMLElement))
        return { label: '<' + node.tagName.toLowerCase() + '>', role: 'surface' };
      return { label: trim(safe(fieldLabel(node)), 100), role: trim(safe(role(node)), 40) };
    }
    if (op === 'prepare') {
      let clickTarget;
      if (el && ['dom_click', 'pw_click', 'cdp_click'].includes(name)) {
        const { ref, signature } = entryFor(el);
        // Keep strict per-node refs for dispatch. Only the repetition detector may
        // reuse an identity after replacement, and only for an unambiguous target.
        const native = el.matches(controlsSelector);
        const semantic = native || customControl(el);
        const identity = JSON.stringify([role(el), signature]);
        const identifiable = el.id
          ? document.querySelectorAll('#' + CSS.escape(el.id)).length === 1
          : native ? fieldLabel(el) !== el.tagName.toLowerCase()
            && !els.some(other => other !== el && role(other) === role(el) && sig(other) === signature)
          : semantic && state.refs.has(ref) &&
            ![...state.refs.values()].some(other => other.node !== el && other.signature === signature);
        const stableId = identifiable ? state.clickIdentities.get(identity) ?? ref : ref;
        if (identifiable) state.clickIdentities.set(identity, stableId);
        // A canvas or an unlabelled surface can contain multiple distinct click targets.
        const localized = !!args.stamp && (!semantic || el.matches('canvas'));
        const rect = el.getBoundingClientRect();
        const hint = rowContext(el)?.hint;
        clickTarget = {
          ref, stableId,
          ...describeHit(el, semantic),
          ...(hint && { rowHint: hint }),
          ...(el.matches('canvas,body,html,svg') && { uncertain: true }),
          ...(localized && { point: { x: Number(args.x) - rect.left, y: Number(args.y) - rect.top } }),
        };
      }
      return { ok: true, data: { confirmation, submissionKeyMaterial, clickTarget } };
    }
    if (confirmation !== approved) fail('confirmation', '需按当前内容重新确认');
    if (op === 'check') return { ok: true, data: {
      confirmation,
      richText: name === 'dom_fill' && el && isEditor(el),
      needsFocus: name === 'dom_fill' && args.mode !== 'insert' && !document.hasFocus(),
    } };
    if (op === 'begin_edit' && name === 'dom_fill' && el) {
      const host = el;
      const current = state;
      const oldHtml = current.refs.get(String(args.ref))?.editorHtml;
      const valid = () => host.isConnected && isEditor(host) && !disabled(host) &&
        !host.closest('[aria-readonly="true"]') && !isPrivate(host) && !host.querySelector(privateSelector) &&
        root.getAttribute(docAttr) === marker && host.getAttribute(refAttr) === args.ref;
      if (!valid() || host === document.body)
        fail('edit_blocked', '无法确认独立且可编辑的正文区域，已停止填写');
      current.edit?.close();
      const selection = window.getSelection();
      const mode = args.mode;
      const atCaret = mode === 'insert';
      if (!selection || (atCaret && (document.activeElement !== host || !selection.isCollapsed ||
          !selection.rangeCount || !host.contains(selection.anchorNode))))
        return fail('edit_blocked', '请先将光标放在正文要插入的位置');
      const caret = atCaret ? selection.getRangeAt(0).cloneRange() : undefined;
      // Focus handlers can reset the selection. Always create our range after focus.
      host.focus({ preventScroll: true });
      if (document.activeElement !== host || !valid() || !centerReceivesPointer(host) ||
          oldHtml !== host.innerHTML)
        fail('edit_blocked', '编辑器焦点或内容已变化，未覆盖已有内容');
      const tail = protectedTail(host);
      const children = Array.from(host.childNodes);
      const suffix = tail ? children.slice(children.indexOf(tail)) : [];
      const suffixHtml = () => suffix.map(n => n instanceof Element ? n.outerHTML : n.textContent).join('');
      const saved = suffixHtml();
      const tailIntact = () => !tail || (suffixHtml() === saved &&
        suffix.every((n, i) => host.childNodes[host.childNodes.length - suffix.length + i] === n));
      const { text: before, offset } = editorText(host, tail, caret);
      const text = String(args.value).replace(/\r\n?/g, '\n');
      const start = mode === 'append' ? before.length : atCaret ? offset : 0;
      if (start === undefined) return fail('edit_blocked', '光标不在可填写的正文内');
      const expected = before.slice(0, start) + text.replace(/\u00a0/g, ' ') +
        (mode === 'replace' ? '' : before.slice(start));
      const range = caret ?? document.createRange();
      let emptyBlock: HTMLElement | undefined;
      // Zero-length text nodes do not appear in innerHTML. A framework can
      // put a caret on one, including on either side of a placeholder BR.
      const placeholderOnly = (block: HTMLElement) => {
        let br = false;
        for (const node of block.childNodes) {
          if (node instanceof Text && node.length === 0) continue;
          if (br || !(node instanceof HTMLBRElement)) return false;
          br = true;
        }
        return true;
      };
      if (!caret) {
        range.selectNodeContents(host);
        const prefix = children.slice(0, children.length - suffix.length)
          .filter(n => n.nodeType !== Node.TEXT_NODE || n.textContent?.trim());
        const first = prefix[0], last = prefix.at(-1);
        if (tail) {
          // Ending at the boundary before a quote lets Chromium merge the quote
          // into the replacement. Select *inside* the editable blocks instead.
          if (!first || !last || !prefix.every(n => n instanceof HTMLElement && n.matches('div,p,pre,h1,h2,h3,h4,h5,h6')))
            return fail('edit_blocked', '无法安全分隔正文与签名或引用，已保留原内容');
          range.setStart(first, 0);
          range.setEnd(last, last.childNodes.length);
        }
        // A BR is a placeholder in a single empty paragraph. Selecting it invites
        // editors to collapse the selection asynchronously before CDP commits.
        // Never infer an empty paragraph from rendered text alone (hidden drafts).
        const block = prefix.length === 1 && first instanceof HTMLElement && first.matches('div,p')
          ? first : host;
        if (!before && placeholderOnly(block)) {
          if (!block.isContentEditable || !block.checkVisibility({ checkOpacity: true }) ||
              block.closest('[hidden],[inert],[aria-hidden="true"],[aria-readonly="true"]'))
            return fail('edit_blocked', '无法确认空白段落可编辑，未填写');
          emptyBlock = block;
          range.setStart(block, 0);
          range.collapse(true);
        } else if (mode === 'append') range.collapse(false);
      }
      if (tail && (range.intersectsNode(tail) || range.startContainer === host))
        fail('edit_blocked', '光标位于签名或引用边界，未填写');
      const skip = expected === before;
      if (!skip) {
        selection.removeAllRanges();
        selection.addRange(range.cloneRange());
      }
      // A Range is live. Keep its original endpoints even if a framework
      // replaces the selected nodes with identical markup before dispatch.
      const { startContainer, startOffset, endContainer, endOffset } = range;
      const sameRange = (r: AbstractRange) => r.startContainer === startContainer && r.startOffset === startOffset &&
        r.endContainer === endContainer && r.endOffset === endOffset;
      const guardReason = (event?: Event): EditGuard | undefined => {
        if (document.activeElement !== host) return 'guard_focus';
        if (!valid() || host.innerHTML !== oldHtml || !tailIntact()) return 'guard_content';
        if (selection.rangeCount !== 1) return 'guard_missing';
        const selected = selection.getRangeAt(0);
        if (!emptyBlock || !event) return sameRange(selected) ? undefined : 'guard_selection';
        // The DOM selection may include the placeholder, while Blink's actual
        // insertion is collapsed inside the same empty block. Check both.
        const block = emptyBlock;
        if (!host.contains(block) || !placeholderOnly(block)) return 'guard_content';
        const inBlock = (r: AbstractRange) => block.contains(r.startContainer) && block.contains(r.endContainer);
        const atStart = selected.collapsed && selected.startContainer === host &&
          selected.startOffset === 0 && host.firstChild === block;
        if (!inBlock(selected) && !atStart) return 'guard_outside';
        if (!(event instanceof InputEvent) || event.isComposing || event.inputType !== 'insertText')
          return 'guard_native';
        const targets = event.getTargetRanges();
        if (targets.length === 0 && sameRange(selected)) return;
        const target = targets[0];
        if (targets.length !== 1 || !target?.collapsed || !inBlock(target)) return 'guard_native';
      };
      if (!skip && guardReason()) fail('edit_blocked', '编辑器选区已变化，未填写');
      let blocked: EditGuard | undefined;
      let beforeInput: Event | undefined;
      let sawInput = false, sawChange = false;
      function guard(event: Event) {
        if (!event.isTrusted) return;
        // Read defaultPrevented after dispatch, when page handlers have run.
        beforeInput = event;
        blocked ??= event.target !== host ? 'guard_focus' : guardReason(event);
        if (blocked) event.preventDefault();
      }
      function recordInput(event: Event) {
        if (!event.isTrusted || event.target !== host) return;
        sawInput = true;
        if (!sawChange && valid()) sawChange = editorText(host, tail).text !== before;
      }
      function finishDispatch() {
        window.removeEventListener('beforeinput', guard, true);
        window.removeEventListener('input', recordInput, true);
      }
      const edit = {
        finishDispatch,
        check(): EditStatus {
          if (blocked) return blocked;
          if (!valid() || !visible(host) || !tailIntact()) return 'lost';
          const actual = editorText(host, tail).text;
          if (actual !== before) sawChange = true;
          if (actual === expected) return 'matched';
          if (actual === before) {
            if (sawChange) return 'restored';
            if (beforeInput?.defaultPrevented) return 'page_cancelled';
            if (sawInput) return 'input_unchanged';
            return beforeInput ? 'no_input' : 'no_events';
          }
          // Formatting differences are diagnostic only, never permission to submit.
          return actual.replace(/\s+/g, '') === expected.replace(/\s+/g, '') ? 'format' : 'different';
        },
        close() {
          clearTimeout(timer);
          finishDispatch();
          if (current.edit === edit) current.edit = undefined;
        },
      };
      const timer = setTimeout(edit.close, 15000);
      current.edit = edit;
      // Preserve runs of spaces under collapsing CSS without changing site styles.
      const insert = /^(normal|nowrap|pre-line)$/.test(getComputedStyle(host).whiteSpace)
        ? text.replace(/^ +| +$| {2,}/gm, spaces => '\u00a0'.repeat(spaces.length)) : text;
      if (!skip) {
        window.addEventListener('input', recordInput, true);
        if (args.localEdit || !text) {
          if (!document.execCommand(text ? 'insertText' : 'delete', false, insert))
            fail('edit_unverified', '编辑器未确认输入，请核对正文');
        } else {
          window.addEventListener('beforeinput', guard, true);
        }
      }
      return { ok: true, data: { text: insert, skip } satisfies EditPlan };
    }
    if (op === 'arm_click' && name === 'cdp_click' && el) {
      if (args.expectedRef && args.expectedRef !== entryFor(el).ref)
        fail('needs_observation', '坐标对应的目标已经变化，请重新观察');
      if (submissionKeyMaterial || approved) armGate(el);
      state.clickProbe?.close();
      const target = el;
      const probe = {
        receipt: { delivery: 'unverified' } as ClickReceipt,
        close() {
          window.removeEventListener('click', record, true);
          if (state.clickProbe === probe) state.clickProbe = undefined;
          clearTimeout(timer);
        },
      };
      // Capture only the trusted browser click at the dispatched point. A page
      // can navigate or stop propagation, in which case delivery stays unknown.
      const record = (event: MouseEvent) => {
        if (!event.isTrusted || event.button !== 0 || Math.abs(event.clientX - Number(args.x)) > 1 ||
            Math.abs(event.clientY - Number(args.y)) > 1 || !(event.target instanceof Element)) return;
        window.removeEventListener('click', record, true);
        const hit = clickControl(event.target) ?? event.target;
        if (hit === target) probe.receipt = { delivery: 'matched' };
        else {
          probe.receipt = { delivery: 'different' };
          if (event.target.closest(privateSelector) || !(hit instanceof HTMLElement) || isPrivate(hit)) return;
          const actual = state.byNode.get(hit);
          probe.receipt.actual = actual && state.refs.has(actual.ref) && actual.signature === sig(hit)
            ? { ref: actual.ref, ...describeHit(hit, true) }
            : describeHit(hit, false);
        }
      };
      const timer = setTimeout(probe.close, 3000);
      state.clickProbe = probe;
      window.addEventListener('click', record, { capture: true, passive: true });
      return { ok: true, data: true };
    }
    // Revalidate at the browser event too. Focus and pointer handlers run
    // between the controller's last check and the actual key, click or submit.
    function armGate(target: HTMLElement) {
      const current = state!;
      current.gate?.close();
      const keyboard = name === 'cdp_key';
      const expected = submissionKeyMaterial ? current.prepared : undefined;
      const signature = sig(target);
      const eventNames = keyboard
        ? ['keydown', ...(args.key === 'Space' ? ['keyup'] : []), 'click', 'submit']
        : ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'submit'];
      const gate = {
        reason: null as string | null,
        close() {
          for (const type of eventNames) window.removeEventListener(type, intercept, true);
          if (current.gate === gate) current.gate = undefined;
          clearTimeout(timer);
        },
      };
      function intercept(event: Event) {
        const path = event.composedPath();
        if (event instanceof KeyboardEvent) {
          if (!event.isTrusted || event.code !== args.key) return;
          if (document.activeElement !== target || !path.includes(target)) gate.reason = '输入焦点已变化';
        } else if (event instanceof SubmitEvent) {
          if (event.submitter !== target && event.target !== expected?.form) return;
          if (event.submitter && event.submitter !== (expected?.submitter ?? target)) gate.reason = '提交控件已变化';
        } else if (keyboard) {
          // Enter can activate the form's default submitter via a trusted click.
          if (!expected || !path.includes(expected.submitter)) return;
        } else if (!path.includes(target)) {
          const retargeted = name === 'cdp_click' && event instanceof MouseEvent && event.isTrusted &&
            Math.abs(event.clientX - Number(args.x)) <= 1 && Math.abs(event.clientY - Number(args.y)) <= 1;
          if (!retargeted && !path.some(n => n instanceof Element && n.getAttribute(refAttr) === args.ref)) return;
          gate.reason = '控件已变化';
        }
        if (!target.isConnected || sig(target) !== signature || disabled(target) ||
            root.getAttribute(docAttr) !== marker || isPrivate(target))
          gate.reason = '控件已变化';
        try {
          if (preview() !== approved) gate.reason = '确认内容已变化';
        } catch {
          gate.reason = '确认内容已变化';
        }
        if (gate.reason) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }
      const timer = setTimeout(() => gate.close(), 30000);
      current.gate = gate;
      for (const type of eventNames) window.addEventListener(type, intercept, true);
    }
    if (op === 'arm_gate' && el && (name === 'pw_click' || name === 'cdp_key')) {
      if (name === 'cdp_key' && document.activeElement !== el)
        fail('confirmation', '输入焦点已变化，请重新确认');
      armGate(el);
      return { ok: true, data: true };
    }
    if (op === 'focus' && el) {
      el.focus({ preventScroll: true });
      if (document.activeElement !== el) fail('needs_observation', '控件未获得键盘焦点');
      // Focus listeners can change an implicit submitter or an associated field.
      if (preview() !== approved) fail('confirmation', '确认内容已变化');
      return { ok: true, data: true };
    }
    if (op === 'execute') {
      if (!el) fail('needs_observation', '没有目标控件');
      if (name === 'dom_fill') {
        let text = String(args.value);
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          if (args.mode === 'append') text = el.value + text;
          if (args.mode === 'insert') {
            const pos = el.selectionStart;
            if (document.activeElement !== el || pos === null || el.selectionEnd !== pos)
              return fail('edit_blocked', '请先将光标放在输入位置');
            text = el.value.slice(0, pos) + text + el.value.slice(pos);
          }
        }
        if (
          el instanceof HTMLInputElement &&
          !el.readOnly &&
          [
            'text',
            'email',
            'url',
            'tel',
            'number',
            'search',
            'date',
            'time',
            'datetime-local',
            'month',
            'week',
          ].includes(el.type)
        ) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
        } else if (el instanceof HTMLTextAreaElement && !el.readOnly) {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
        } else fail('needs_observation', '控件不支持文本输入');
        if (readValue(el!) !== text) fail('edit_unverified', '输入后的值与请求不符，请核对页面');
        el!.dispatchEvent(new Event('input', { bubbles: true }));
        el!.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (name === 'dom_select' && el instanceof HTMLSelectElement) {
        const option = Array.from(el.options).find(
          (o) => !o.disabled && (o.value === args.value || o.text === args.value),
        );
        if (!option) fail('needs_observation', '找不到可用的选项');
        el.value = option!.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (name === 'dom_click') {
        el!.click();
      } else fail('invalid', 'Unsupported DOM action');
      return { ok: true, data: { dispatched: true } };
    }
    fail('invalid', 'Unsupported page operation');
  } catch (e) {
    return {
      ok: false,
      code: (e as Error & { code?: string }).code || 'page_error',
      message: (e as Error).message || '页面操作失败',
    };
  }
  return { ok: false, code: 'invalid', message: 'Unsupported operation' };
}
