import type { ClickReceipt, ClickTarget } from '../page';
import type { Args } from '../tools';
import { controlsSelector, disabled, trim, type PageView } from './dom';
import { privateSelector } from './privacy';
import { docAttr, refAttr, type PageState } from './state';
import { reviewAction, verifyApproval } from './approval';

function describeHit(view: PageView, node: Element, semantic: boolean) {
  const { safe, fieldLabel, role } = view;
  if (!semantic || !(node instanceof HTMLElement))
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
  return {
    ref, stableId,
    ...describeHit(view, el, semantic),
    ...(hint && { rowHint: hint }),
    ...(el.matches('canvas,body,html,svg') && { uncertain: true }),
    ...(localized && { point: { x: Number(args.x) - rect.left, y: Number(args.y) - rect.top } }),
  };
}

export function armClick(view: PageView, target: HTMLElement, args: Args) {
  const { state, clickControl, isPrivate, sig } = view;
  state.clickProbe?.close();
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
        ? { ref: actual.ref, ...describeHit(view, hit, true) }
        : describeHit(view, hit, false);
    }
  };
  const timer = setTimeout(probe.close, 3000);
  state.clickProbe = probe;
  window.addEventListener('click', record, { capture: true, passive: true });
}

// Revalidate at the browser event too. Focus and pointer handlers run
// between the controller's last check and the actual key, click or submit.
export function armGate(
  view: PageView, target: HTMLElement, args: Args, approved: string | null, expected: PageState['prepared'],
) {
  const { state: current, sig, root, isPrivate } = view;
  const name = String(args.action);
  current.gate?.close();
  const keyboard = name === 'cdp_key';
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
        root.getAttribute(docAttr) !== current.marker || isPrivate(target))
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
  for (const type of eventNames) window.addEventListener(type, intercept, true);
}
