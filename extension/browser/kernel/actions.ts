import { isClickTool, isBrowserTool, isWriteTool } from '../effects';
import type { KernelOperation } from '../page';
import type { Args } from '../tools';
import { reviewAction, verifyApproval } from './approval';
import { armClick, armGate, clickTarget } from './click';
import { disabled, pageView, type PageView } from './dom';
import { findInPage, readRange, reveal } from './reading';
import { attachFiles } from './upload';
import { editField } from './fields';
import { beginEdit, isEditor } from './edit';
import { scrollPage } from './observe';
import { inspectScreen } from './screen';
import { beginTyping, setSelection } from './selection';
import { activeElement, deepHit, isElement } from './tree';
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
  const { state, sig, clickControl, inViewport, centerReceivesPointer, publicUrl } = view;
  let el: HTMLElement | undefined;
  if (args.ref) {
    const entry = state.refs.get(String(args.ref));
    if (
      !entry ||
      !entry.node.isConnected ||
      !view.roots.includes(entry.node.getRootNode() as Document | ShadowRoot) ||
      sig(entry.node) !== entry.signature ||
      entry.node.getAttribute(refAttr) !== entry.ref ||
      view.queryAll('[' + refAttr + '="' + entry.ref + '"]').length !== 1
    )
      fail('needs_observation', '控件已变化，请重新观察');
    el = entry.node;
    if (name.startsWith('pw_') && el.getRootNode() !== document)
      fail('needs_observation', '嵌套控件请用 DOM 工具读取和操作');
  }
  if (args.stamp) {
    if (inspectScreen(view, args).stamp !== args.stamp) fail('needs_observation', '截图已过期，请重新截图');
    const x = Number(args.x),
      y = Number(args.y);
    const hit = deepHit(x, y);
    if (!isElement(hit, HTMLElement) && !isElement(hit, SVGElement))
      fail('needs_observation', '坐标没有可操作目标');
    if (hit.closest('iframe,frame,object,embed,video') ||
        !view.roots.includes(hit.getRootNode() as Document | ShadowRoot))
      fail('needs_observation', '坐标落在无法核对的嵌入区域');
    el = (clickControl(hit) || hit) as HTMLElement;
    if (args.endX !== undefined) {
      const target = deepHit(Number(args.endX), Number(args.endY));
      if (!target || target.ownerDocument !== el.ownerDocument || target.closest('iframe,frame,object,embed,video'))
        fail('needs_observation', '拖动终点不在当前文档内');
    }
  }
  if (el?.closest('iframe,object,embed')) fail('needs_observation', '目标不在当前文档内');
  if (el && !['pw_read', 'pw_wait'].includes(name)) {
    const pointing = name === 'cdp_hover' || name === 'cdp_wheel';
    if ((!pointing && (disabled(el) || isElement(el, HTMLElement) && view.pager(el)?.disabled)) || !visible(el))
      fail('needs_observation', '控件不可用，请重新观察');
    if (!args.stamp) {
      if (!inViewport(el)) fail('needs_observation', '控件已离开视口，请重新定位');
      if (!centerReceivesPointer(el)) fail('needs_observation', '控件中心被遮挡，请检查当前弹层或截图');
    }
    if (isElement(el, HTMLAnchorElement) && el.hasAttribute('href') &&
        !pointing &&
        (!['cdp_key', 'cdp_shortcut'].includes(name) || args.key === 'Enter' || args.key === 'Space')) {
      if (el.hasAttribute('download') && name !== 'cdp_download')
        fail('unsupported_link', '下载链接需使用 cdp_download 确认后激活');
      const blob = name === 'cdp_download' && el.protocol === 'blob:' && el.origin === location.origin;
      if (!blob && !publicUrl(el.href)) fail('unsupported_link', '目标链接不是可打开的普通 HTTP/HTTPS 地址，未激活');
      const target = el.target.toLowerCase();
      if (target && target !== '_self' && !(target === '_blank' && el.origin === location.origin))
        fail('unsupported_link', '目标链接要求在其他窗口或未授权标签页中打开，未激活');
    }
  }
  return el;
}

export function pageAction(state: PageState, op: KernelOperation, args: Args, approved: string | null) {
  const name = String(args.action);
  if (!isBrowserTool(name)) fail('invalid', 'Unsupported browser action');
  if (name === 'dom_history') return { confirmation: null };
  if (name === 'dom_navigate') return checkNavigation(args);
  // Untargeted reads have no approval or target to check. Defer the full privacy
  // and layout scan until observation or capture actually consumes it.
  if (!isWriteTool(name) && !args.ref && !args.stamp && (op === 'prepare' || op === 'check')) {
    if (op === 'check' && approved !== null) fail('confirmation', '需按当前内容重新确认');
    return { confirmation: null };
  }

  const view = pageView(state);
  if (name === 'dom_find') return findInPage(view, args);
  if (name === 'dom_read') return readRange(view, args);
  if (name === 'dom_reveal') return reveal(view, args, op === 'execute');
  if (name === 'dom_scroll') return scrollPage(view, args, op === 'execute');
  if (name === 'cdp_segment') {
    const current = args.target === 'document' ? scrollY : state.areas.get(String(args.target))?.scrollTop;
    if (current === undefined) fail('needs_observation', '截图区域已变化，请重新观察');
    return scrollPage(view, { target: args.target, axis: 'y', delta: Number(args.top) - current }, op === 'execute');
  }

  const el = actionTarget(view, name, args);
  if (name === 'dom_upload' && (!isElement(el, HTMLInputElement) || el.type !== 'file' || el.webkitdirectory))
    fail('needs_observation', '请选择可见的原生文件上传控件');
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
  if (op === 'check' && el && (name === 'cdp_dialog' || name === 'cdp_download')) {
    // Identify the initiating frame without exporting its DOM or private URL.
    const framePath: number[] = [];
    for (let win: Window | null = el.ownerDocument.defaultView; win && win !== window; win = win.parent) {
      let i = 0;
      while (i < win.parent.length && win.parent.frames[i] !== win) i++;
      if (i === win.parent.length || win.parent === win) fail('needs_observation', '嵌套页面已变化');
      framePath.unshift(i);
    }
    const link = name === 'cdp_download' && isElement(el, HTMLAnchorElement) ? view.publicUrl(el.href) : '';
    return { framePath, link: link ? link.split('#')[0] : undefined };
  }
  if (op === 'check') return {
    confirmation: review.confirmation,
    richText: name === 'dom_fill' && el && isEditor(el),
    needsFocus: name === 'dom_fill' && args.mode !== 'insert' && !document.hasFocus(),
  };
  if (!el) fail('needs_observation', '没有目标控件');
  if (op === 'execute') {
    if (name === 'dom_upload') return attachFiles(el as HTMLInputElement, args.attachments);
    if (name === 'dom_selection') return setSelection(view, el, args);
    if (name === 'dom_click' || name === 'cdp_dialog' || name === 'cdp_download') {
      el.click();
      return { dispatched: true };
    }
    return editField(el, args, state.refs.get(String(args.ref))!);
  }
  if (op === 'begin_edit' && name === 'dom_fill') return beginEdit(view, el, args);
  if (op === 'begin_edit' && name === 'cdp_type') return beginTyping(view, el, args);
  if (op === 'arm_click' && ['cdp_click', 'cdp_double_click', 'cdp_right_click'].includes(name)) {
    if (args.expectedRef && args.expectedRef !== view.entryFor(el).ref)
      fail('needs_observation', '坐标对应的目标已经变化，请重新观察');
    if (name !== 'cdp_click' || review.submission || approved) armGate(view, el, args, approved, review.submission);
    armClick(view, el, args);
    return true;
  }
  if (op === 'arm_gate' && (name === 'pw_click' || name === 'cdp_key' || name === 'cdp_shortcut')) {
    if (name !== 'pw_click' && activeElement() !== el)
      fail('confirmation', '输入焦点已变化，请重新确认');
    armGate(view, el, args, approved, review.submission);
    return true;
  }
  if (op === 'focus') {
    el.focus({ preventScroll: true });
    if (activeElement() !== el) fail('needs_observation', '控件未获得键盘焦点');
    // Focus listeners can change an implicit submitter or an associated field.
    verifyApproval(reviewAction(view, el, args), approved, review.submission);
    return true;
  }
  fail('invalid', 'Unsupported page operation');
}
