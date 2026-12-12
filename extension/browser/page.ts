import type { Args } from './tools';

export interface Control {
  ref: string;
  role: string;
  label: string;
  disabled: boolean;
  blocked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  value?: string;
  href?: string;
  options?: { value: string; label: string }[];
}
export interface PageObservation {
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
  stableId?: string;
  uncertain?: boolean;
  point?: { x: number; y: number };
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Screen {
  stamp: string;
  width: number;
  height: number;
  masks: Box[];
  crop: Box;
  controls: { ref: string; label: string; rect: Box }[];
}
type RefEntry = { node: HTMLElement; signature: string; ref: string };
type PageState = {
  marker: string;
  refs: Map<string, RefEntry>;
  byNode: WeakMap<HTMLElement, RefEntry>;
  clickIdentities: Map<string, string>;
  epoch: number;
  observedUrl: string;
  pageVisit: number;
  dispose(): void;
  gate?: { close(): void; reason: string | null };
  observer: MutationObserver;
};
export type KernelReply = { ok: true; data: unknown } | { ok: false; code: string; message: string };

// Chrome serializes this function into the main frame's extension-isolated world.
export function pageKernel(op: string, marker: string, args: Args, approved: string | null): KernelReply {
  try {
    function fail(code: string, message: string): never {
      throw Object.assign(new Error(message), { code });
    }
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
        if (event.target !== document && event.target !== window) state.epoch++;
      };
      const state: PageState = {
        marker,
        dispose() {
          state.observer.disconnect();
          state.gate?.close();
          window.removeEventListener('scroll', shifted, true);
        },
        refs: new Map(),
        byNode: new WeakMap(),
        clickIdentities: new Map(),
        epoch: 0,
        observedUrl: location.href,
        pageVisit: 0,
        observer: new MutationObserver((mutations) => {
          if (mutations.some((m) => m.attributeName !== docAttr && m.attributeName !== refAttr))
            state.epoch++;
        }),
      };
      stateHolder.__tabPilotBrowser = state;
      window.addEventListener('scroll', shifted, true);
      root.setAttribute(docAttr, marker);
      state.observer.observe(root, {
        subtree: true,
        attributes: true,
        childList: true,
        characterData: true,
      });
      return { ok: true, data: { origin: location.origin } };
    }
    const state = stateHolder.__tabPilotBrowser;
    if (!state || state.marker !== marker || root.getAttribute(docAttr) !== marker)
      return { ok: false, code: 'stale_document', message: '目标文档已变化，请重新绑定标签页' };
    if (op === 'revision')
      return { ok: true, data: [marker, state.epoch, scrollX, scrollY, innerWidth, innerHeight].join(':') };
    if (op === 'clear_gate') {
      const reason = state.gate?.reason;
      state.gate?.close();
      if (reason) fail('confirmation', reason);
      return { ok: true, data: true };
    }
    if (op === 'revoke_gate') {
      if (state.gate) state.gate.reason = '该次操作已取消';
      return { ok: true, data: true };
    }
    const trim = (v: string, n: number) => v.replace(/\s+/g, ' ').trim().slice(0, n);
    const obviousSecrets =
      /密码|验证码|证件号|银行卡|身份证|安全码|api[\s_-]?key|access[\s_-]?token|authorization|secret|pass(word|code)?\b|one[\s-]?time|credit[\s_-]?card|card[\s_-]?(number|no)|cc[\s_-]?(num|csc)|cvv|otp|cvc/i;
    const genericSecret =
      /(?:\bBearer\s+[A-Za-z0-9._~+\/-]{8,}|\bsk-[A-Za-z0-9_-]{10,}|\bgh[pousr]_[a-zA-Z0-9]{16,}|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
    const privateSelector =
      '[data-private],[data-sensitive],[data-1p-ignore],[autocomplete^="cc-"],[autocomplete="one-time-code"],input[type="password"],input[type="file"]';
    const controlsSelector =
      'a[href],button,select,textarea,input:not([type="hidden"]),[contenteditable]:not([contenteditable="false"]),[role="button"],[role="tab"],[role="link"],[role="checkbox"],[role="slider"],[role="combobox"],[role="textbox"],canvas';
    const els = Array.from(document.querySelectorAll<HTMLElement>(controlsSelector));
    function fieldLabel(el: HTMLElement): string {
      const labels = (el as HTMLInputElement).labels;
      return (
        el.getAttribute('aria-label') ||
        (el.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .filter(Boolean)
          .map((id) => document.getElementById(id)?.textContent || '')
          .join(' ') ||
        (labels?.length
          ? Array.from(labels)
              .map((l) => l.textContent || '')
              .join(' ')
          : '') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        (el.matches('button,a,[role="button"],[role="link"],[role="tab"]') ? el.innerText : '') ||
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
    const values = privateNodes.flatMap((el) => {
      const value = (el as HTMLInputElement).value;
      return [typeof value === 'string' ? value : '', el.textContent || ''].filter(Boolean);
    });
    function safe(text: string) {
      let value = text.replace(genericSecret, '[已隐藏]');
      for (const secret of values) if (secret) value = value.split(secret).join('[已隐藏]');
      return value;
    }
    function publicUrl(raw: string) {
      try {
        const url = new URL(raw, location.href);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
        url.hash = '';
        for (const key of [...url.searchParams.keys()]) {
          if (
            obviousSecrets.test(key) ||
            /^(code|sig|signature|token|auth|key|ticket|session(id)?)$/i.test(key) ||
            safe(url.searchParams.get(key) || '') !== url.searchParams.get(key)
          )
            url.searchParams.delete(key);
        }
        return safe(url.href);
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
        style.opacity !== '0' &&
        !el.closest('[hidden],[inert],[aria-hidden="true"]')
      );
    }
    function inViewport(el: HTMLElement) {
      const r = el.getBoundingClientRect();
      return visible(el) && r.right > 0 && r.bottom > 0 && r.left < width && r.top < height;
    }
    function centerReceivesPointer(el: HTMLElement) {
      const r = el.getBoundingClientRect();
      const x = (Math.max(r.left, 0) + Math.min(r.right, width)) / 2;
      const y = (Math.max(r.top, 0) + Math.min(r.bottom, height)) / 2;
      return el.contains(document.elementFromPoint(x, y));
    }
    function sig(el: HTMLElement) {
      const row = el.closest('tr,[role="row"],li,article,[data-id],[data-key]');
      return JSON.stringify([
        el.tagName,
        el.getAttribute('type'),
        el.id,
        el.getAttribute('name'),
        el.getAttribute('href'),
        trim(fieldLabel(el), 250),
        row?.id,
        row?.getAttribute('data-id'),
        row?.getAttribute('data-key'),
        trim(row?.textContent || '', 320),
      ]);
    }
    function role(el: HTMLElement) {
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
      el.matches(':disabled,[aria-disabled="true"]') || Boolean(el.closest('[inert]'));
    const readValue = (el: HTMLElement) => {
      if (el instanceof HTMLInputElement)
        return el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return el.value;
      if (el.isContentEditable) return el.innerText;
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
    function control(el: HTMLElement, ref: string): Control {
      const item: Control = {
        ref,
        role: role(el),
        label: safe(trim(fieldLabel(el), 160)),
        disabled: disabled(el),
      };
      if (el.hasAttribute('aria-selected')) item.selected = el.getAttribute('aria-selected') === 'true';
      if (el.hasAttribute('aria-expanded')) item.expanded = el.getAttribute('aria-expanded') === 'true';
      if (!centerReceivesPointer(el)) item.blocked = true;
      const val = readValue(el);
      if (val !== undefined) item.value = safe(trim(val, 320));
      if (el instanceof HTMLAnchorElement) item.href = publicUrl(el.href);
      if (el instanceof HTMLSelectElement)
        item.options = Array.from(el.options)
          .slice(0, 40)
          .map((o) => ({ value: safe(trim(o.value, 120)), label: safe(trim(o.text, 120)) }));
      return item;
    }
    if (op === 'observe') {
      const controls: Control[] = [],
        next = new Map<string, RefEntry>();
      let truncated = false;
      for (const el of els) {
        if (!inViewport(el) || isPrivate(el)) continue;
        if (controls.length >= 110) {
          truncated = true;
          break;
        }
        const entry = entryFor(el);
        if (el.getAttribute(refAttr) !== entry.ref) el.setAttribute(refAttr, entry.ref);
        next.set(entry.ref, entry);
        controls.push(control(el, entry.ref));
      }
      state.refs = next;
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
        const range = document.createRange();
        range.selectNodeContents(node);
        if (
          !Array.from(range.getClientRects()).some(
            (r) => r.bottom > 0 && r.top < height && r.right > 0 && r.left < width,
          )
        )
          continue;
        const text = safe(trim(node.textContent, Math.min(500, 6000 - units)));
        if (text) {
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
        scrollY,
        origin: location.origin,
        url: publicUrl(location.href),
        title: safe(trim(document.title, 180)),
        text: lines.join('\n'),
        controls,
        rows,
        viewport: { width, height },
        truncated,
      };
      return { ok: true, data };
    }
    function screen(): Screen {
      // Frame contents and embedded documents cannot be audited from the top document.
      if (
        Array.from(document.querySelectorAll<HTMLElement>('iframe,frame,object,embed,video')).some(inViewport)
      )
        fail('privacy', '视口内含无法核对敏感内容的嵌入区域，已暂停截图和坐标操作');
      const masksFor = new Set(privateNodes.filter(inViewport));
      // A site can mirror a field or credential outside the input. Mask the text container as well.
      const walker = document.createTreeWalker(document.body || root, NodeFilter.SHOW_TEXT);
      let scanned = 0;
      while (walker.nextNode()) {
        if (++scanned > 50000) fail('privacy', '页面过大，无法完整检查截图中的敏感内容');
        const p = walker.currentNode.parentElement,
          text = walker.currentNode.textContent || '';
        if (p && !p.closest('script,style,noscript,template') && safe(text) !== text && inViewport(p))
          masksFor.add(p);
      }
      for (const e of els) {
        const value = readValue(e);
        if (value && safe(value) !== value && inViewport(e)) masksFor.add(e);
      }
      const masks = [...masksFor].map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left - 6, y: r.top - 6, w: r.width + 12, h: r.height + 12 };
      });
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
      const controls = [...state!.refs.values()]
        .filter(
          (e) =>
            e.node.matches('canvas,[role="slider"],input[type="range"]') &&
            inViewport(e.node) &&
            !isPrivate(e.node),
        )
        .map((e) => ({ ref: e.ref, label: safe(trim(fieldLabel(e.node), 160)), rect: bounds(e.node) }));
      const viewport = window.visualViewport;
      if (viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop))
        fail('needs_observation', '请结束触控放大后再截图');
      return {
        width,
        height,
        masks,
        crop,
        controls,
        stamp: JSON.stringify([
          width,
          height,
          scrollX,
          scrollY,
          devicePixelRatio,
          viewport?.width,
          viewport?.height,
          state!.epoch,
          masks,
          controls.map((c) => [c.ref, c.rect]),
        ]),
      };
    }
    if (op === 'screen') return { ok: true, data: screen() };
    const name = String(args.action);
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
      el = (hit!.closest(controlsSelector) || hit) as HTMLElement;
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
        el instanceof HTMLAnchorElement &&
        (el.hasAttribute('download') ||
          (el.target && el.target.toLowerCase() !== '_self' &&
            !(el.target.toLowerCase() === '_blank' && el.origin === location.origin)) ||
          !publicUrl(el.href))
      )
        fail('permission', '需要在已授权标签页内打开 HTTP/HTTPS 链接');
    }
    const activation = ['pw_click', 'dom_click', 'cdp_click', 'cdp_drag', 'cdp_key'].includes(name);
    let submissionKeyMaterial: string | undefined;
    function preview() {
      if (!el || !activation) return null;
      const form = (el as HTMLInputElement).form || el.closest('form');
      const nativeClick = ['pw_click', 'dom_click', 'cdp_click'].includes(name);
      const plainLink = nativeClick && el instanceof HTMLAnchorElement && !form && !el.hasAttribute('onclick');
      const label = trim(fieldLabel(el), 160);
      const receiptLookup = plainLink && /^(?:查看|查询|打开).*(?:回执|凭证)|^(?:view|check|look up)\b.*\breceipt/i.test(label);
      const commit = !receiptLookup &&
        /提交|报名|发送|购买|支付|确认|保存|删除|注销|submit|register|checkout|purchase|pay|send|save|delete|remove/i.test(
          label,
        );
      if (!args.confirmBeforeAction && plainLink && !commit)
        return null;
      if (name === 'cdp_drag' && el.matches('canvas,input[type="range"],[role="slider"]')) return null;
      if (
        !args.confirmBeforeAction && name === 'cdp_key' &&
        /^Arrow|^(Home|End|Escape)$/.test(String(args.key)) &&
        el.matches('input,textarea,select,[contenteditable],[role="slider"],[role="combobox"]')
      )
        return null;
      if (!args.confirmBeforeAction && nativeClick && el.matches('input[type="checkbox"],input[type="radio"],select,[role="checkbox"]'))
        return null;
      const filterLabel =
        /^(搜索|查询|筛选|应用筛选|过滤|排序|升序|降序|下一页|上一页|search|filter|apply filters?|sort|next page|previous page)$/i;
      const lookup = nativeClick && filterLabel.test(trim(fieldLabel(el), 100));
      if (lookup && !args.confirmBeforeAction) return null;
      const heading =
        '允许在 ' + location.origin + ' 执行 ' + name + '（' + safe(trim(fieldLabel(el), 160)) + '）？';
      const container = el.closest('[role="form"],[role="dialog"],dialog,fieldset');
      const nearby = form
        ? Array.from(form.elements)
        : container
          ? Array.from(container.querySelectorAll<HTMLElement>(controlsSelector))
          : els.filter((e) => (e as HTMLInputElement).form == null && inViewport(e));
      const fields = nearby.filter(
        (e): e is HTMLElement =>
          e instanceof HTMLElement &&
          !e.matches('input[type="hidden"],button,input[type="submit"]') &&
          readValue(e) !== undefined,
      );
      if (fields.some(isPrivate)) fail('privacy', '操作涉及受保护的表单字段，请在网页中手动处理');
      const details = fields.map((f) => safe(fieldLabel(f)) + ' = ' + safe(readValue(f) ?? ''));
      const nativeSubmit = form && (
        (name === 'cdp_key' && args.key === 'Enter')
        || (nativeClick && el.matches('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]'))
      );
      if (!lookup && (nativeSubmit || commit)) {
        const submitter =
          form && name === 'cdp_key' && args.key === 'Enter'
            ? form.querySelector<HTMLElement>(
                'button:not([type]),button[type="submit"],input[type="submit"]',
              ) || el
            : el;
        submissionKeyMaterial = JSON.stringify({
          origin: location.origin,
          target: form ? publicUrl(form.action) : publicUrl(location.href),
          label: safe(trim(fieldLabel(submitter), 160)),
          fields: details,
        });
      }
      const coordinates = args.stamp
        ? '\n坐标 ' + [args.x, args.y, args.endX, args.endY].filter((n) => n !== undefined).join(', ')
        : '';
      const key = args.key ? '\n按键 ' + args.key : '';
      const result = [heading + coordinates + key, ...details].join('\n');
      if (result.length > 12000) fail('permission', '表单内容超过确认预览长度，请手动处理');
      return result;
    }
    const confirmation = preview();
    if (op === 'prepare') {
      let clickTarget;
      if (el && ['dom_click', 'pw_click', 'cdp_click'].includes(name)) {
        const { ref, signature } = entryFor(el);
        // Keep strict per-node refs for dispatch. Only the repetition detector may
        // reuse an identity after replacement, and only for an unambiguous target.
        const identity = JSON.stringify([role(el), signature]);
        const identifiable = el.id
          ? document.querySelectorAll('#' + CSS.escape(el.id)).length === 1
          : el.matches(controlsSelector) && fieldLabel(el) !== el.tagName.toLowerCase()
            && !els.some(other => other !== el && role(other) === role(el) && sig(other) === signature);
        const stableId = identifiable ? state.clickIdentities.get(identity) ?? ref : ref;
        if (identifiable) state.clickIdentities.set(identity, stableId);
        // A canvas or an unlabelled surface can contain multiple distinct click targets.
        const localized = !!args.stamp && (!el.matches(controlsSelector) || el.matches('canvas'));
        const rect = el.getBoundingClientRect();
        clickTarget = {
          ref, stableId,
          ...(el.matches('canvas,body,html,svg') && { uncertain: true }),
          ...(localized && { point: { x: Number(args.x) - rect.left, y: Number(args.y) - rect.top } }),
        };
      }
      return { ok: true, data: { confirmation, submissionKeyMaterial, clickTarget } };
    }
    if (confirmation !== approved) fail('confirmation', '需按当前内容重新确认');
    if (op === 'check') return { ok: true, data: { confirmation } };
    if (op === 'arm_gate' && el && name === 'pw_click') {
      state.gate?.close();
      const target = el,
        entry = state.refs.get(String(args.ref));
      const eventNames = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'submit'];
      const gate = {
        reason: null as string | null,
        close() {
          for (const type of eventNames) window.removeEventListener(type, intercept, true);
          if (state.gate === gate) state.gate = undefined;
          clearTimeout(timer);
        },
      };
      function intercept(event: Event) {
        const path = event.composedPath();
        const refHit = path.find(
          (node) => node instanceof Element && node.getAttribute(refAttr) === args.ref,
        );
        if (
          !path.includes(target) &&
          !refHit &&
          !(event instanceof SubmitEvent && event.submitter === target)
        )
          return;
        if (
          (refHit && refHit !== target) ||
          !entry ||
          !target.isConnected ||
          sig(target) !== entry.signature ||
          root.getAttribute(docAttr) !== marker
        )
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
      state.gate = gate;
      for (const type of eventNames) window.addEventListener(type, intercept, true);
      return { ok: true, data: true };
    }
    if (op === 'focus' && el) {
      el.focus({ preventScroll: true });
      if (document.activeElement !== el) fail('needs_observation', '控件未获得键盘焦点');
      return { ok: true, data: true };
    }
    if (op === 'execute') {
      if (name === 'dom_scroll') {
        window.scrollBy({ top: Number(args.delta), behavior: 'instant' });
        return { ok: true, data: { scrollY } };
      }
      if (!el) fail('needs_observation', '没有目标控件');
      if (name === 'dom_fill') {
        const text = String(args.value);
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
        } else if (el!.isContentEditable) {
          el!.textContent = text;
        } else fail('needs_observation', '控件不支持文本输入');
        if (readValue(el!) !== text) fail('unknown_result', '输入后的值与请求不符，请核对页面');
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
