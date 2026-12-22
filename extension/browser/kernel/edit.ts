import type { EditGuard, EditPlan, EditStatus } from '../page';
import type { Args } from '../tools';
import { disabled, type PageView } from './dom';
import { privateSelector } from './privacy';
import { docAttr, fail, refAttr, stateHolder, type PageState } from './state';
import { visible } from './viewport';
import { activeElement, deepSelection, deepTarget, isElement } from './tree';

export const isEditor = (el: HTMLElement) => el.isContentEditable && !el.parentElement?.isContentEditable &&
  !(isElement(el, HTMLInputElement) || isElement(el, HTMLTextAreaElement));

// A reply editor often shares one editing host with the original message and signature.
// Only a distinct, editable prefix may be changed. Keep the whole suffix intact.
export function protectedTail(host: HTMLElement) {
  const fixed = [
    'blockquote', 'hr', 'img', 'video', 'audio', 'iframe', 'object', 'embed', 'table',
    '[contenteditable]', 'xm-signature', 'article[data-mail-origin="true"]',
    '[data-signature]', '[data-smartmail]', '[class*="signature" i]',
    '[id*="signature" i]', '[class*="mail_quote" i]', '[id*="mail_quote" i]',
    '.gmail_quote', '.moz-cite-prefix', '#divRplyFwdMsg', '[type="cite"]', privateSelector,
  ].join(',');
  return Array.from(host.childNodes).find(node =>
    (isElement(node, Element) && (node.matches(fixed) || node.querySelector(fixed))) ||
    /^(?:-{2,}\s*(?:原始邮件|原邮件|original message|forwarded message)|--\s*$|On .+ wrote:)/im.test(node.textContent || ''),
  );
}

// Chromium represents one empty line as <div><br></div>. Counting both
// the block boundary and its placeholder BR (innerText) adds a phantom LF.
export function editorText(host: HTMLElement, until?: ChildNode, caret?: Range, locate?: number) {
  let offset: number | undefined;
  let point: [Node, number] | undefined;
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
      if (isElement(node, HTMLElement)) {
        const style = getComputedStyle(node);
        if (node.hidden || style.display === 'none' || style.visibility === 'hidden' ||
            node.matches('script,style,template')) continue;
        if (node.tagName === 'BR') {
          if (!point && locate === base + out.length) point = [parent, i - 1];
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
        const content = format(raw);
        if (!point && locate !== undefined) {
          // Map a rendered UTF-16 offset back to the raw text node, accounting
          // for whitespace collapsed by CSS and synthetic block separators.
          const at = locate - base - out.length;
          if (at >= 0 && at <= content.length) {
            let lo = 0, hi = raw.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if (format(raw.slice(0, mid)).length <= at) lo = mid;
              else hi = mid - 1;
            }
            point = [node, lo];
          }
        }
        out += content;
        hasLine = true;
        afterBlock = false;
      }
    }
    if (caret?.startContainer === parent && caret.startOffset === i) offset = base + out.length;
    if (!point && locate === base + out.length) point = [parent, i];
    return out;
  }
  return { text: block(host, 0).replace(/\u00a0/g, ' '), offset, point };
}

export const readValue = (el: HTMLElement) => {
  if (isElement(el, HTMLInputElement))
    return el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value;
  if (isElement(el, HTMLTextAreaElement) || isElement(el, HTMLSelectElement)) return el.value;
  if (isEditor(el)) return editorText(el).text;
  return undefined;
};

// Zero-length text nodes do not appear in innerHTML. A framework can
// put a caret on one, including on either side of a placeholder BR.
function placeholderOnly(block: HTMLElement) {
  let br = false;
  for (const node of block.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && !node.textContent) continue;
    if (br || !isElement(node, HTMLBRElement)) return false;
    br = true;
  }
  return true;
}

function selectionGuard(
  host: HTMLElement, selection: Selection, range: Range, emptyBlock: HTMLElement | undefined,
  unchanged: () => boolean,
) {
  // A Range is live. Keep its original endpoints even if a framework
  // replaces the selected nodes with identical markup before dispatch.
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const sameRange = (r: AbstractRange) => r.startContainer === startContainer && r.startOffset === startOffset &&
    r.endContainer === endContainer && r.endOffset === endOffset;
  return (event?: Event): EditGuard | undefined => {
    if (activeElement() !== host) return 'guard_focus';
    if (!unchanged()) return 'guard_content';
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
    if (!(event instanceof host.ownerDocument.defaultView!.InputEvent) || event.isComposing || event.inputType !== 'insertText')
      return 'guard_native';
    const targets = event.getTargetRanges();
    if (targets.length === 0 && sameRange(selected)) return;
    const target = targets[0];
    if (targets.length !== 1 || !target?.collapsed || !inBlock(target)) return 'guard_native';
  };
}

// Plan against the captured editor before installing any input listeners.
// The source text and protected tail never leave the isolated world.
function planEdit(view: PageView, host: HTMLElement, args: Args) {
  const { state: current, root, centerReceivesPointer } = view;
  const { marker } = current;
  const oldHtml = current.refs.get(String(args.ref))?.editorHtml;
  const valid = () => host.isConnected && isEditor(host) && !disabled(host) &&
    !host.closest('[aria-readonly="true"]') &&
    root.getAttribute(docAttr) === marker && host.getAttribute(refAttr) === args.ref;
  if (!valid() || host === host.ownerDocument.body)
    fail('edit_blocked', '无法确认独立且可编辑的正文区域，已停止填写');
  current.edit?.close();
  const selection = deepSelection(host);
  const mode = args.mode;
  const atCaret = mode === 'insert';
  if (!selection || (atCaret && (activeElement() !== host || !selection.isCollapsed ||
      !selection.rangeCount || !host.contains(selection.anchorNode))))
    return fail('edit_blocked', '请先将光标放在正文要插入的位置');
  const caret = atCaret ? selection.getRangeAt(0).cloneRange() : undefined;
  // Focus handlers can reset the selection. Always create our range after focus.
  host.focus({ preventScroll: true });
  if (activeElement() !== host || !valid() || !centerReceivesPointer(host) ||
      oldHtml !== host.innerHTML)
    fail('edit_blocked', '编辑器焦点或内容已变化，未覆盖已有内容');
  const tail = protectedTail(host);
  const children = Array.from(host.childNodes);
  const suffix = tail ? children.slice(children.indexOf(tail)) : [];
  const suffixHtml = () => suffix.map(n => isElement(n, Element) ? n.outerHTML : n.textContent).join('');
  const saved = suffixHtml();
  const tailIntact = () => !tail || (suffixHtml() === saved &&
    suffix.every((n, i) => host.childNodes[host.childNodes.length - suffix.length + i] === n));
  const { text: before, offset } = editorText(host, tail, caret);
  const text = String(args.value).replace(/\r\n?/g, '\n');
  const start = mode === 'append' ? before.length : atCaret ? offset : 0;
  if (start === undefined) return fail('edit_blocked', '光标不在可填写的正文内');
  const expected = before.slice(0, start) + text.replace(/\u00a0/g, ' ') +
    (mode === 'replace' ? '' : before.slice(start));
  const range = caret ?? host.ownerDocument.createRange();
  let emptyBlock: HTMLElement | undefined;
  if (!caret) {
    range.selectNodeContents(host);
    const prefix = children.slice(0, children.length - suffix.length)
      .filter(n => n.nodeType !== Node.TEXT_NODE || n.textContent?.trim());
    const first = prefix[0], last = prefix.at(-1);
    if (tail) {
      // Ending at the boundary before a quote lets Chromium merge the quote
      // into the replacement. Select *inside* the editable blocks instead.
      if (!first || !last || !prefix.every(n => isElement(n, HTMLElement) && n.matches('div,p,pre,h1,h2,h3,h4,h5,h6')))
        return fail('edit_blocked', '无法安全分隔正文与签名或引用，已保留原内容');
      range.setStart(first, 0);
      range.setEnd(last, last.childNodes.length);
    }
    // A BR is a placeholder in a single empty paragraph. Selecting it invites
    // editors to collapse the selection asynchronously before CDP commits.
    // Never infer an empty paragraph from rendered text alone (hidden drafts).
    const block = prefix.length === 1 && first && isElement(first, HTMLElement) && first.matches('div,p')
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
  const guardReason = selectionGuard(host, selection, range, emptyBlock,
    () => valid() && host.innerHTML === oldHtml && tailIntact());
  if (!skip && guardReason()) fail('edit_blocked', '编辑器选区已变化，未填写');
  return { text, skip, valid, guardReason, tail, tailIntact, before, expected };
}

export function beginEdit(view: PageView, host: HTMLElement, args: Args): EditPlan {
  const { state: current } = view;
  const { text, skip, valid, guardReason, tail, tailIntact, before, expected } = planEdit(view, host, args);
  const owner = host.ownerDocument.defaultView!;
  let blocked: EditGuard | undefined;
  let beforeInput: Event | undefined;
  let sawInput = false, sawChange = false;
  function guard(event: Event) {
    if (!event.isTrusted) return;
    // Read defaultPrevented after dispatch, when page handlers have run.
    beforeInput = event;
    blocked ??= deepTarget(event) !== host ? 'guard_focus' : guardReason(event);
    if (blocked) event.preventDefault();
  }
  function recordInput(event: Event) {
    if (!event.isTrusted || deepTarget(event) !== host) return;
    sawInput = true;
    if (!sawChange && valid()) sawChange = editorText(host, tail).text !== before;
  }
  function finishDispatch() {
    owner.removeEventListener('beforeinput', guard, true);
    owner.removeEventListener('input', recordInput, true);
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
    owner.addEventListener('input', recordInput, true);
    if (args.localEdit || !text) {
      if (!host.ownerDocument.execCommand(text ? 'insertText' : 'delete', false, insert))
        fail('edit_unverified', '编辑器未确认输入，请核对正文');
    } else {
      owner.addEventListener('beforeinput', guard, true);
    }
  }
  return { text: insert, skip };
}

export async function editStatus(state: PageState): Promise<EditStatus> {
  // Sample in the document, not the service worker: its timers can be
  // throttled between injections. Never repeat the actual insertion.
  const edit = state.edit;
  edit?.finishDispatch();
  const deadline = performance.now() + 1200;
  let stableSince: number | undefined;
  for (;;) {
    if (!edit || state.edit !== edit || stateHolder.__tabPilotBrowser !== state)
      return 'lost';
    const status = edit.check();
    const now = performance.now();
    if (status === 'matched') {
      stableSince ??= now;
      if (now - stableSince >= 240) {
        edit.verified?.();
        return status;
      }
    } else {
      stableSince = undefined;
      if (status === 'lost' || status.startsWith('guard_') || now >= deadline)
        return status;
    }
    await new Promise(resolve => setTimeout(resolve, 85));
  }
}
