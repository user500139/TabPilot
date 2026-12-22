import type { Args } from '../tools';
import { disabled } from './dom';
import { readValue } from './edit';
import { fail, type RefEntry } from './state';
import { isElement } from './tree';

function optionState(option: HTMLOptionElement) {
  return { node: option, label: option.label, value: option.value, selected: option.selected, disabled: disabled(option) };
}

export function rememberOption(entry: RefEntry, option: HTMLOptionElement) {
  (entry.options ??= new Map()).set(option.index, optionState(option));
}

// Keep identities inside the isolated document. Different options may share a submitted value.
function select(el: HTMLSelectElement, args: Args, entry: RefEntry) {
  const options = Array.from(el.options);
  let requested: HTMLOptionElement[];
  const mode = args.action === 'dom_select' ? (el.multiple ? 'add' : 'replace') : args.mode;
  if (args.action === 'dom_select') {
    requested = options.filter(o => o.label === args.value || o.value === args.value);
    if (requested.length !== 1) fail('needs_observation', '选项缺失或不唯一，请用 dom_read 读取 options 后按序号选择');
  } else {
    requested = (args.indexes as string[]).map(index => {
      const o = options[Number(index)];
      if (!o || String(o.index) !== index) fail('needs_observation', '选项序号无效，请重新读取');
      return o;
    });
  }
  if (!el.multiple && (mode !== 'replace' || requested.length !== 1))
    fail('invalid', '单选框只允许替换为一个选项');
  const next = new Set(mode === 'replace' ? [] : Array.from(el.selectedOptions));
  for (const o of requested) {
    if (disabled(o)) fail('needs_observation', '目标选项或所在分组已禁用');
    if (mode === 'remove') next.delete(o);
    else next.add(o);
  }
  for (const o of options) {
    if (!requested.includes(o) && o.selected === next.has(o)) continue;
    if (disabled(o) && el.multiple) fail('needs_observation', '不能更改已禁用的选项');
    const prior = entry.options?.get(o.index);
    if (!prior || prior.node !== o || prior.value !== o.value || prior.label !== o.label ||
        prior.disabled !== disabled(o) || prior.selected !== o.selected)
      fail('needs_observation', '选项未读取或已变化，请用 dom_read 重新核对选项');
  }
  const expected = [...next].map(optionState);
  const matches = () => el.selectedOptions.length === expected.length &&
    expected.every(o => o.node.selected && o.node.closest('select') === el &&
      o.label === o.node.label && o.value === o.node.value && o.disabled === disabled(o.node));
  if (matches()) return { dispatched: false, verified: true };
  if (!el.multiple) el.selectedIndex = requested[0]!.index;
  else for (const o of options) if (o.selected !== next.has(o)) o.selected = next.has(o);
  return notify(el, matches);
}

async function notify(el: HTMLElement, matches: () => boolean) {
  if (!matches()) fail('edit_unverified', '写入的值与请求不符，请核对页面');
  const EventType = el.ownerDocument.defaultView!.Event;
  el.dispatchEvent(new EventType('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new EventType('change', { bubbles: true }));
  // Controlled fields can be reset by the listener or the next render.
  await new Promise<void>(resolve => {
    const timeout = setTimeout(resolve, 80);
    requestAnimationFrame(() => { clearTimeout(timeout); resolve(); });
  });
  if (!el.isConnected || !matches()) fail('edit_unverified', '页面在操作后改写或替换了控件，请核对最终值');
  return { dispatched: true, verified: true };
}

export function editField(el: HTMLElement, args: Args, entry: RefEntry) {
  if ((args.action === 'dom_select' || args.action === 'dom_select_options') && isElement(el, HTMLSelectElement))
    return select(el, args, entry);
  if (args.action !== 'dom_fill') fail('invalid', '目标不支持此操作');
  if ((!isElement(el, HTMLInputElement) && !isElement(el, HTMLTextAreaElement)) || el.readOnly ||
      (isElement(el, HTMLInputElement) && !/^(text|email|password|url|tel|number|search|date|time|datetime-local|month|week)$/.test(el.type)))
    fail('needs_observation', '控件不支持文本输入');
  let text = String(args.value);
  if (args.mode === 'append') text = el.value + text;
  if (args.mode === 'insert') {
    const pos = el.selectionStart;
    if ((el.getRootNode() as Document | ShadowRoot).activeElement !== el || pos === null || el.selectionEnd !== pos)
      fail('edit_blocked', '请先将光标放在输入位置');
    text = el.value.slice(0, pos) + text + el.value.slice(pos);
  }
  const win = el.ownerDocument.defaultView!;
  const type = isElement(el, HTMLInputElement) ? win.HTMLInputElement : win.HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(type.prototype, 'value')!.set!.call(el, text);
  return notify(el, () => readValue(el) === text);
}
