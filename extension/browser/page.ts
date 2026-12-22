import type { Args } from './tools';

export function isFilterRole(role: string) {
  return ['search', 'searchbox', 'combobox', 'textbox', 'text', 'checkbox', 'radio',
    'number', 'date', 'time', 'datetime-local', 'week', 'month', 'range', 'switch'].includes(role);
}

export interface Control {
  ref: string;
  role: string;
  label: string;
  rowHint?: string;
  disabled: boolean;
  // 1-based among fields with the same role and label in document order,
  // independent of viewport clipping and ephemeral action refs.
  fieldIndex?: number;
  pager?: { page?: number };
  blocked?: boolean;
  focused?: boolean;
  selection?: { start: number; end: number };
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  value?: string;
  richText?: boolean;
  protectedTail?: boolean;
  href?: string;
  options?: { value: string; label: string; selected?: boolean; disabled?: boolean }[];
  multiple?: boolean;
  optionCount?: number;
  valueLength?: number;
  labelTruncated?: true;
  selectionTruncated?: true;
  truncated?: boolean;
}
export interface ScrollArea {
  target: string;
  label: string;
  left: number;
  maxLeft: number;
  width: number;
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
  axis: 'x' | 'y';
  atTop?: boolean;
  atBottom?: boolean;
  atLeft?: boolean;
  atRight?: boolean;
}
export interface TableObservation {
  sort?: { column: number; direction: string }[];
  label?: string;
  scrollTarget?: string;
  verticalTarget?: string;
  kind?: 'list';
  coverage?: {
    wholeTable?: true;
    scope: 'rendered' | 'window';
    renderedRows: number;
    first?: number;
    last?: number;
    indexed: boolean;
    headers: number;
    // Bounds of a stable, normally laid-out HTML table, not a declared total.
    domRange?: { first: number; last: number; revision: string };
    splitHeader?: boolean;
    missingHeaders?: boolean;
    missingColumns?: boolean;
    busy?: boolean;
  };
  columns: string[];
  columnIndexes?: number[];
  rowCount?: number;
  columnCount?: number;
  rows: { index: number; cells: (string | null)[]; refs?: string[] }[];
  spans?: { row: number; column: number; rowSpan: number; colSpan: number }[];
  truncated: boolean;
}
// Page size counts logical records. The independent DOM budget applies to
// physical rows, including details spanned by a single logical record.
export const maxScanRows = 500;
export type PageSize = {
  value: number;
  queryKey?: string;
  ref?: string;
  // Only a native select or a currently open, associated listbox
  // can supply actionable options. No handle is issued off screen.
  options?: { size: number; ref?: string; value?: string }[];
};
export interface PageObservation {
  tables?: TableObservation[];
  // A unique numbered pager may be outside the viewport. Its position is
  // observable, but only a visible control can have an actionable ref.
  pagination?: { page: number; firstRef?: string; pageSize?: PageSize; total?: number };
  offscreenPager?: boolean;
  // A private dom_reveal match, never a click ref.
  pagerMatch?: string;
  scrollAreas?: ScrollArea[];
  pageVisit?: number;
  history?: { back: boolean; forward: boolean };
  scrollY?: number;
  scrollX?: number;
  origin: string;
  url: string;
  title: string;
  text: string;
  textTruncated?: boolean;
  controlsTruncated?: boolean;
  dialogCount?: number;
  busy?: boolean;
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
  segment?: { target: string; top: number; max: number; atBottom: boolean; height: number;
    overlap: number; nextTop: number | null; clipped: boolean };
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
  | 'begin_edit' | 'edit_status' | 'type_progress' | 'end_edit'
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
