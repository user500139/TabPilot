import type { EditStatus } from '../page';
import type { Args } from '../tools';
import { disabled, type PageView } from './dom';
import { editorText, isEditor, protectedTail, readValue } from './edit';
import { docAttr, fail, refAttr } from './state';
import { activeElement, deepSelection, deepTarget, isElement } from './tree';
import { visible } from './viewport';

function nativeText(el: HTMLElement): el is HTMLTextAreaElement | HTMLInputElement {
  return isElement(el, HTMLTextAreaElement) || isElement(el, HTMLInputElement) && el.selectionStart !== null;
}

export function selectionOffsets(el: HTMLElement) {
  if (nativeText(el)) return { start: el.selectionStart!, end: el.selectionEnd! };
  if (!isEditor(el)) return;
  const selection = deepSelection(el);
  if (selection?.rangeCount !== 1) return;
  const range = selection.getRangeAt(0).cloneRange();
  const tail = protectedTail(el);
  if (!el.contains(range.commonAncestorContainer) || (tail && range.intersectsNode(tail))) return;
  const start = editorText(el, tail, range).offset;
  range.collapse(false);
  const end = selection.isCollapsed ? start : editorText(el, tail, range).offset;
  if (start !== undefined && end !== undefined) return { start, end };
}

export function setSelection(view: PageView, el: HTMLElement, args: Args) {
  const start = Number(args.start), end = Number(args.end);
  const rich = isEditor(el);
  if ((!rich && !nativeText(el)) || el === el.ownerDocument.body)
    fail('edit_blocked', '目标不支持设置文本选区');
  const before = readValue(el);
  el.focus({ preventScroll: true });
  const valid = () => el.isConnected && activeElement() === el && !disabled(el) &&
    readValue(el) === before && (!rich || view.state.refs.get(String(args.ref))?.editorHtml === el.innerHTML);
  if (!valid() || !view.centerReceivesPointer(el)) fail('edit_blocked', '控件焦点或内容已变化');
  const tail = rich ? protectedTail(el) : undefined;
  const text = rich ? editorText(el, tail).text : before!;
  const splitsSurrogate = (i: number) => i > 0 && text.codePointAt(i - 1)! > 0xffff;
  if (end > text.length || splitsSurrogate(start) || splitsSurrogate(end))
    fail('edit_blocked', '选区超出正文范围或切分了字符');
  if (nativeText(el)) el.setSelectionRange(start, end);
  else {
    const selection = deepSelection(el);
    const first = editorText(el, tail, undefined, start).point;
    const last = end === start ? first : editorText(el, tail, undefined, end).point;
    if (!selection || !first || !last) return fail('edit_blocked', '无法定位正文选区');
    const range = el.ownerDocument.createRange();
    range.setStart(...first);
    range.setEnd(...last);
    if (tail && range.intersectsNode(tail)) fail('edit_blocked', '选区涉及受保护的签名或引用');
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const result = selectionOffsets(el);
  if (!valid() || !result || result.start !== start || result.end !== end)
    fail('edit_unverified', '设置后选区已变化，请重新观察');
  return { dispatched: true, verified: true };
}

// Keep the draft and its selection inside the isolated world. Check every key
// against the verified prefix, then use the same settled-value check as dom_fill.
export function beginTyping(view: PageView, el: HTMLElement, args: Args) {
  view.state.edit?.close();
  const rich = isEditor(el);
  const field = nativeText(el);
  if ((!field && !rich) || el === el.ownerDocument.body || (field && el.readOnly) ||
      el.closest('[aria-readonly="true"]') || activeElement() !== el)
    fail('edit_blocked', '目标不是已聚焦的可编辑文本控件');
  const entry = view.state.refs.get(String(args.ref));
  if (!entry || (rich && entry.editorHtml !== el.innerHTML))
    fail('edit_blocked', '正文已变化，请重新观察');
  const selected = selectionOffsets(el);
  if (!selected) return fail('edit_blocked', '无法核对选区，请先设置光标位置');
  const selectionEnd = selected.end;
  const tail = rich ? protectedTail(el) : undefined;
  const suffix = tail ? Array.from(el.childNodes).slice(Array.from(el.childNodes).indexOf(tail)) : [];
  const tailHtml = () => suffix.map(n => isElement(n, Element) ? n.outerHTML : n.textContent);
  const saved = JSON.stringify(tailHtml());
  const value = () => rich ? editorText(el, tail).text : readValue(el);
  const original = value()!;
  const left = original.slice(0, selected.start), right = original.slice(selected.end);
  const characters = [...String(args.value)];
  const win = el.ownerDocument.defaultView!;
  let count = 0, typed = '', blocked: EditStatus | undefined;
  function check(): EditStatus {
    if (blocked) return blocked;
    if (!el.isConnected || disabled(el) || !visible(el) || activeElement() !== el ||
        view.root.getAttribute(docAttr) !== view.state.marker || el.getAttribute(refAttr) !== args.ref ||
        (field && el.readOnly) || el.closest('[aria-readonly=true]') ||
        (tail && (protectedTail(el) !== tail || JSON.stringify(tailHtml()) !== saved ||
          suffix.some((n, i) => el.childNodes[el.childNodes.length - suffix.length + i] !== n))))
      return 'lost';
    if (value() !== (count ? left + typed + right : original)) return 'different';
    if (count === characters.length) return 'matched';
    const current = selectionOffsets(el);
    const start = left.length + typed.length;
    if (!current || current.start !== start || current.end !== (count ? start : selectionEnd))
      return 'guard_selection';
    return 'input_unchanged';
  }
  let allowed = false;
  function guard(event: Event) {
    if (!event.isTrusted) return;
    if (deepTarget(event) !== el || check() !== 'input_unchanged') blocked = 'guard_focus';
    if (event instanceof win.InputEvent) {
      if (event.inputType !== 'insertText' || event.data !== characters[count]) blocked = 'guard_native';
      allowed = !blocked;
    }
    if (blocked) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  function input(event: Event) {
    if (!event.isTrusted || deepTarget(event) !== el) return;
    if (!allowed) blocked = 'guard_native';
    else {
      typed += characters[count++]!;
      if (rich) typed = typed.replace(/\u00a0/g, ' ');
      allowed = false;
    }
  }
  function finishDispatch() {
    win.removeEventListener('keydown', guard, true);
    win.removeEventListener('beforeinput', guard, true);
    win.removeEventListener('input', input, true);
  }
  const edit = {
    finishDispatch,
    check,
    verified() {
      if (field) entry.observedValue = left + typed + right;
    },
    progress: () => ({ count, status: check() }),
    close() {
      finishDispatch();
      clearTimeout(timer);
      if (view.state.edit === edit) view.state.edit = undefined;
    },
  };
  const timer = setTimeout(edit.close, 30000);
  view.state.edit = edit;
  win.addEventListener('keydown', guard, true);
  win.addEventListener('beforeinput', guard, true);
  win.addEventListener('input', input, true);
  return true;
}
