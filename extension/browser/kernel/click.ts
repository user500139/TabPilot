import type { ClickReceipt, ClickTarget } from '../page';
import type { Args } from '../tools';
import { controlsSelector, disabled, trim, type PageView } from './dom';
import { privateSelector } from './privacy';
import { docAttr, refAttr, type PageState } from './state';
import { reviewAction, verifyApproval } from './approval';
import { isEditor, protectedTail } from './edit';
import { selectionOffsets } from './selection';
import { activeElement, composedClosest, deepTarget, frameTransform, isElement } from './tree';

// CDP receives viewport coordinates. DOM events report client coordinates
// relative to the document that received the input.
function localPoint(el: Element, args: Args) {
  let x = Number(args.x), y = Number(args.y);
  const frames: HTMLElement[] = [];
  for (let frame = el.ownerDocument.defaultView?.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement)
    frames.unshift(frame as HTMLElement);
  for (const frame of frames) {
    const box = frameTransform(frame);
    x = (x - box.x) / box.sx;
    y = (y - box.y) / box.sy;
  }
  return { x, y };
}

function describeHit(view: PageView, node: Element, semantic: boolean) {
  const { safe, fieldLabel, role } = view;
  if (!semantic || !isElement(node, HTMLElement))
    return { label: '<' + node.tagName.toLowerCase() + '>', role: 'surface' };
  return { label: trim(safe(fieldLabel(node)), 100), role: trim(safe(role(node)), 40) };
}

export function clickTarget(view: PageView, el: HTMLElement, args: Args): ClickTarget {
  const { state, entryFor, customControl, role, fieldLabel, els, sig, rowContext } = view;
  const { ref, signature } = entryFor(el);
  // Keep strict per-node refs for dispatch. Only the repetition detector may
  // reuse an identity after replacement, and only for an unambiguous target.
  const native = el.matches(controlsSelector);
  const semantic = native || customControl(el);
  const identity = JSON.stringify([role(el), signature]);
  const identifiable = el.id
    ? el.getRootNode() === document && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1
    : native ? fieldLabel(el) !== el.tagName.toLowerCase()
      && !els.some(other => other !== el && role(other) === role(el) && sig(other) === signature)
    : semantic && state.refs.has(ref) &&
      ![...state.refs.values()].some(other => other.node !== el && other.signature === signature);
  const stableId = identifiable ? state.clickIdentities.get(identity) ?? ref : ref;
  if (identifiable) state.clickIdentities.set(identity, stableId);
  // A canvas or an unlabelled surface can contain multiple distinct click targets.
  const localized = !!args.stamp && (!semantic || el.matches('canvas'));
  const point = localPoint(el, args);
  const rect = el.getBoundingClientRect();
  const hint = rowContext(el)?.hint;
  return {
    ref, stableId,
    ...describeHit(view, el, semantic),
    ...(hint && { rowHint: hint }),
    ...(el.matches('canvas,body,html,svg') && { uncertain: true }),
    ...(localized && { point: { x: point.x - rect.left, y: point.y - rect.top } }),
  };
}

export function armClick(view: PageView, target: HTMLElement, args: Args) {
  const { state, clickControl, isPrivate, sig } = view;
  const owner = target.ownerDocument.defaultView!;
  const eventName = args.action === 'cdp_double_click' ? 'dblclick'
    : args.action === 'cdp_right_click' ? 'contextmenu' : 'click';
  const point = localPoint(target, args);
  state.clickProbe?.close();
  const probe = {
    receipt: { delivery: 'unverified' } as ClickReceipt,
    close() {
      owner.removeEventListener(eventName, record, true);
      if (state.clickProbe === probe) state.clickProbe = undefined;
      clearTimeout(timer);
    },
  };
  // Capture only the trusted browser click at the dispatched point. A page
  // can navigate or stop propagation, in which case delivery stays unknown.
  const record = (event: MouseEvent) => {
    const actualTarget = deepTarget(event);
    if (!event.isTrusted || event.button !== (eventName === 'contextmenu' ? 2 : 0) ||
        Math.abs(event.clientX - point.x) > 1 || Math.abs(event.clientY - point.y) > 1 ||
        !isElement(actualTarget, Element)) return;
    owner.removeEventListener(eventName, record, true);
    const hit = clickControl(actualTarget) ?? actualTarget;
    if (hit === target) probe.receipt = { delivery: 'matched' };
    else {
      probe.receipt = { delivery: 'different' };
      if (composedClosest(actualTarget, privateSelector) || !isElement(hit, HTMLElement) || isPrivate(hit)) return;
      const actual = state.byNode.get(hit);
      probe.receipt.actual = actual && state.refs.has(actual.ref) && actual.signature === sig(hit)
        ? { ref: actual.ref, ...describeHit(view, hit, true) }
        : describeHit(view, hit, false);
    }
  };
  const timer = setTimeout(probe.close, 3000);
  state.clickProbe = probe;
  owner.addEventListener(eventName, record, { capture: true, passive: true });
}

// Revalidate at the browser event too. Focus and pointer handlers run
// between the controller's last check and the actual key, click or submit.
export function armGate(
  view: PageView, target: HTMLElement, args: Args, approved: string | null, expected: PageState['prepared'],
) {
  const { state: current, sig, root } = view;
  const name = String(args.action);
  current.gate?.close();
  const keyboard = name === 'cdp_key' || name === 'cdp_shortcut';
  const owner = target.ownerDocument.defaultView!;
  const point = localPoint(target, args);
  const signature = sig(target);
  const tail = keyboard && isEditor(target) ? protectedTail(target) : undefined;
  const eventNames = keyboard
    ? ['keydown', ...(args.key === 'Space' ? ['keyup'] : []), ...(tail ? ['beforeinput'] : []), 'click', 'submit']
    : ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu', 'submit'];
  const gate = {
    reason: null as string | null,
    close() {
      for (const type of eventNames) owner.removeEventListener(type, intercept, true);
      if (current.gate === gate) current.gate = undefined;
      clearTimeout(timer);
    },
  };
  function intercept(event: Event) {
    const path = event.composedPath();
    if (event instanceof owner.KeyboardEvent) {
      if (!event.isTrusted || (event.code !== args.key && event.code !== 'Key' + args.key)) return;
      if (activeElement() !== target || !path.includes(target)) gate.reason = '输入焦点已变化';
    } else if (tail && event instanceof owner.InputEvent) {
      // Keyboard edits must respect the same quote/signature boundary as
      // dom_selection and dom_fill, including a deletion across the boundary.
      if (!event.isTrusted) return;
      if (!path.includes(target) || !selectionOffsets(target) || protectedTail(target) !== tail ||
          event.getTargetRanges().some(r => {
            const range = target.ownerDocument.createRange();
            range.setStart(r.startContainer, r.startOffset);
            range.setEnd(r.endContainer, r.endOffset);
            return range.intersectsNode(tail);
          })) gate.reason = '编辑涉及签名或引用，请先定位正文选区';
    } else if (event instanceof owner.SubmitEvent) {
      if (event.submitter !== target && event.target !== expected?.form) return;
      if (event.submitter && event.submitter !== (expected?.submitter ?? target)) gate.reason = '提交控件已变化';
    } else if (keyboard) {
      // Enter can activate the form's default submitter via a trusted click.
      if (!expected || !path.includes(expected.submitter)) return;
    } else if (!path.includes(target)) {
      const retargeted = args.stamp && event instanceof owner.MouseEvent && event.isTrusted &&
        Math.abs(event.clientX - point.x) <= 1 && Math.abs(event.clientY - point.y) <= 1;
      if (!retargeted && !path.some(n => isElement(n, Element) && n.getAttribute(refAttr) === args.ref)) return;
      gate.reason = '控件已变化';
    }
    if (!target.isConnected || sig(target) !== signature || disabled(target) ||
        root.getAttribute(docAttr) !== current.marker)
      gate.reason = '控件已变化';
    try {
      verifyApproval(reviewAction(view, target, args), approved, expected);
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
  for (const type of eventNames) owner.addEventListener(type, intercept, true);
}
