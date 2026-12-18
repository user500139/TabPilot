import { isClickTool, isBrowserTool, isWriteTool } from '../effects';
import type { KernelOperation } from '../page';
import type { Args } from '../tools';
import { reviewAction, verifyApproval } from './approval';
import { armClick, armGate, clickTarget } from './click';
import { disabled, pageView, type PageView } from './dom';
import { beginEdit, isEditor, readValue } from './edit';
import { scrollPage } from './observe';
import { privateSelector } from './privacy';
import { inspectScreen } from './screen';
import { fail, refAttr, type PageState } from './state';
import { visible } from './viewport';

function checkNavigation(args: Args) {
  let target: URL;
  try {
    target = new URL(String(args.url));
  } catch {
    return fail('invalid', '需要有效的绝对 HTTP/HTTPS 地址');
  }
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password)
    fail('permission', '仅支持普通网页链接');
  if (target.origin !== location.origin) fail('origin_changed', '请在目标网页重新发送任务');
  return { confirmation: null };
}

function actionTarget(view: PageView, name: string, args: Args) {
  const { state, sig, clickControl, isPrivate, inViewport, centerReceivesPointer, publicUrl } = view;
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
    el = entry.node;
  }
  if (args.stamp) {
    if (inspectScreen(view, args).stamp !== args.stamp) fail('needs_observation', '截图已过期，请重新截图');
    const x = Number(args.x),
      y = Number(args.y);
    const hit = document.elementFromPoint(x, y);
    if (!(hit instanceof HTMLElement) && !(hit instanceof SVGElement))
      fail('needs_observation', '坐标没有可操作目标');
    if (hit.closest(privateSelector)) fail('privacy', '目标属于受保护内容');
    el = (clickControl(hit) || hit) as HTMLElement;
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
    if (el instanceof HTMLAnchorElement && el.hasAttribute('href') &&
        (name !== 'cdp_key' || args.key === 'Enter' || args.key === 'Space')) {
      if (el.hasAttribute('download')) fail('unsupported_link', '目标是下载链接，未激活');
      if (!publicUrl(el.href)) fail('unsupported_link', '目标链接不是可打开的普通 HTTP/HTTPS 地址，未激活');
      const target = el.target.toLowerCase();
      if (target && target !== '_self' && !(target === '_blank' && el.origin === location.origin))
        fail('unsupported_link', '目标链接要求在其他窗口或未授权标签页中打开，未激活');
    }
  }
  return el;
}

function executeDom(el: HTMLElement, name: string, args: Args) {
  if (name === 'dom_click') {
    el.click();
    return { dispatched: true };
  }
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
    if (el instanceof HTMLInputElement && !el.readOnly &&
        ['text', 'email', 'url', 'tel', 'number', 'search', 'date', 'time', 'datetime-local', 'month', 'week'].includes(el.type)) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    } else if (el instanceof HTMLTextAreaElement && !el.readOnly) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    } else fail('needs_observation', '控件不支持文本输入');
    if (readValue(el) !== text) fail('edit_unverified', '输入后的值与请求不符，请核对页面');
  } else if (name === 'dom_select' && el instanceof HTMLSelectElement) {
    const option = Array.from(el.options).find(
      (o) => !o.disabled && (o.value === args.value || o.text === args.value),
    );
    if (!option) fail('needs_observation', '找不到可用的选项');
    el.value = option.value;
  } else fail('invalid', 'Unsupported DOM action');
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { dispatched: true };
}

export function pageAction(state: PageState, op: KernelOperation, args: Args, approved: string | null) {
  const name = String(args.action);
  if (!isBrowserTool(name)) fail('invalid', 'Unsupported browser action');
  if (name === 'dom_navigate') return checkNavigation(args);
  // Untargeted reads have no approval or target to check. Defer the full privacy
  // and layout scan until observation or capture actually consumes it.
  if (!isWriteTool(name) && !args.ref && !args.stamp && (op === 'prepare' || op === 'check')) {
    if (op === 'check' && approved !== null) fail('confirmation', '需按当前内容重新确认');
    return { confirmation: null };
  }

  const view = pageView(state);
  if (name === 'dom_scroll') return scrollPage(view, args, op === 'execute');

  const el = actionTarget(view, name, args);
  const review = reviewAction(view, el, args);
  if (op === 'prepare') {
    state.prepared = review.submission;
    return {
      confirmation: review.confirmation,
      submissionKeyMaterial: review.submissionKeyMaterial,
      clickTarget: el && isClickTool(name)
        ? clickTarget(view, el, args) : undefined,
    };
  }

  verifyApproval(review, approved, state.prepared);
  if (op === 'check') return {
    confirmation: review.confirmation,
    richText: name === 'dom_fill' && el && isEditor(el),
    needsFocus: name === 'dom_fill' && args.mode !== 'insert' && !document.hasFocus(),
  };
  if (!el) fail('needs_observation', '没有目标控件');
  if (op === 'execute') return executeDom(el, name, args);
  if (op === 'begin_edit' && name === 'dom_fill') return beginEdit(view, el, args);
  if (op === 'arm_click' && name === 'cdp_click') {
    if (args.expectedRef && args.expectedRef !== view.entryFor(el).ref)
      fail('needs_observation', '坐标对应的目标已经变化，请重新观察');
    if (review.submission || approved) armGate(view, el, args, approved, review.submission);
    armClick(view, el, args);
    return true;
  }
  if (op === 'arm_gate' && (name === 'pw_click' || name === 'cdp_key')) {
    if (name === 'cdp_key' && document.activeElement !== el)
      fail('confirmation', '输入焦点已变化，请重新确认');
    armGate(view, el, args, approved, review.submission);
    return true;
  }
  if (op === 'focus') {
    el.focus({ preventScroll: true });
    if (document.activeElement !== el) fail('needs_observation', '控件未获得键盘焦点');
    // Focus listeners can change an implicit submitter or an associated field.
    verifyApproval(reviewAction(view, el, args), approved, review.submission);
    return true;
  }
  fail('invalid', 'Unsupported page operation');
}
