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
export type EditGuard = 'guard_focus' | 'guard_content' | 'guard_selection'
  | 'guard_missing' | 'guard_outside' | 'guard_native';
export type EditStatus = EditGuard | 'matched' | 'format' | 'different' | 'lost'
  | 'page_cancelled' | 'restored' | 'input_unchanged' | 'no_input' | 'no_events';
export type EditPlan = { text: string; skip: boolean };

export type KernelReply = { ok: true; data: unknown } | { ok: false; code: string; message: string };

export type KernelOperation =
  | 'bind' | 'renew' | 'revision' | 'probe_revision' | 'observe' | 'screen'
  | 'prepare' | 'check' | 'execute' | 'focus'
  | 'begin_edit' | 'edit_status' | 'end_edit'
  | 'arm_click' | 'read_click' | 'arm_gate' | 'clear_gate' | 'revoke_gate';

export type KernelWorld = typeof globalThis & { __tabPilotKernelV1?: typeof pageKernel };

// Chrome serializes only this function. Its imports must remain type-only.
// The bundled kernel lives in the isolated main frame for the lifetime of its document.
export async function pageKernel(
  op: KernelOperation, marker: string, args: Args, approved: string | null,
): Promise<KernelReply> {
  // A cross-origin navigation also loses the kernel. Report the authorization
  // failure before considering whether a same-origin rebind is possible.
  const origin = op === 'bind' ? args.expectedOrigin : args.__expectedOrigin;
  if (origin && origin !== location.origin)
    return { ok: false, code: 'origin_changed', message: '页面已跨源，请重新授权' };
  const run = (globalThis as KernelWorld).__tabPilotKernelV1;
  if (typeof run !== 'function')
    return { ok: false, code: 'stale_document', message: '目标文档已变化，请重新绑定标签页' };
  return run(op, marker, args, approved);
}
