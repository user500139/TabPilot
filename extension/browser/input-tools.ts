import type { Args, ToolFactory } from './tools';
import { field, standalone } from '../../host/src/shared/mask';

type Parameter = NonNullable<Parameters<ToolFactory>[2]>[string];
export const modifiers = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const editKeys = ['A', 'B', 'I', 'U', 'Y', 'Z'];

export function inputTools(
  tool: ToolFactory, ref: Parameter, snapshot: Parameter, number: (description: string) => Parameter,
  keys: string[],
) {
  const point = { snapshot, x: number('Image pixel X'), y: number('Image pixel Y') };
  return [
    tool('cdp_hover', 'Move the pointer without pressing a button to reveal a tooltip or menu.', point),
    tool('cdp_right_click', 'Right-click a screenshot point to open a page context menu.', point),
    tool('cdp_double_click', 'Double-click a screenshot point, e.g. to edit a cell. Never use for a submission.', point),
    tool('cdp_wheel', 'Send a real mouse wheel event over a screenshot point. Use dom_scroll for ordinary scrolling.', {
      ...point,
      deltaX: { type: 'number', minimum: -4000, maximum: 4000, description: 'Horizontal CSS pixels, positive right' },
      deltaY: { type: 'number', minimum: -4000, maximum: 4000, description: 'Vertical CSS pixels, positive down' },
    }),
    tool('cdp_shortcut', 'Send a modified key to a focused control, e.g. Shift+Tab, Control+A or Meta+Shift+ArrowLeft. Letters require Control or Meta.', {
      ref, key: { type: 'string', enum: [...keys, ...editKeys], description: 'Base key' },
      modifiers: { type: 'array', items: { type: 'string', enum: Object.keys(modifiers) }, minItems: 1, maxItems: 4, description: 'Use each modifier once' },
    }),
    tool('dom_selection', 'Focus a text control and select the half-open range [start,end). Equal offsets place the caret. Use UTF-16 offsets, excluding a protected editor tail.', {
      ref,
      start: { type: 'integer', minimum: 0, description: 'Start, inclusive' },
      end: { type: 'integer', minimum: 0, description: 'End, exclusive' },
    }),
    tool('cdp_type', 'Type up to 256 characters individually at the caret or over the selection, e.g. for autocomplete. Use dom_selection first for a precise position. For multiline input use dom_fill.', {
      ref, value: { type: 'string', minLength: 1, maxLength: 256, description: 'Single-line text' },
    }),
    tool('cdp_dialog', 'After confirmation, click a control once and handle one matching native dialog. Use only exact known, non-sensitive text. Never pass credentials, codes or tokens.', {
      ref, kind: { type: 'string', enum: ['alert', 'confirm', 'prompt'], description: 'Expected dialog type' },
      expected: { type: 'string', maxLength: 1024, description: 'Exact expected dialog message, up to 1024 characters' },
      accept: { type: 'boolean', description: 'Accept a matching dialog or dismiss it' },
      response: { type: 'string', maxLength: 1024, description: 'Plain non-sensitive text for accepted prompts only. Otherwise use the empty string.' },
    }),
    tool('cdp_download', 'After confirmation, click an observed download link or export control once and monitor completion in this tab. Does not open the file.', { ref }),
  ];
}

export function checkInputArgs(name: string, args: Args) {
  if (name === 'cdp_dialog') {
    const expected = String(args.expected), response = String(args.response);
    if (response && (args.kind !== 'prompt' || !args.accept))
      throw new Error('Only an accepted prompt takes a response');
    if ([expected, response].some(s => s.length > 1024 || field.test(s) || s.search(standalone) >= 0 ||
        /[\0\u202a-\u202e\u2066-\u2069]/.test(s)))
      throw new Error('Dialog text must be short, non-sensitive plain text');
  }
  if (name === 'cdp_shortcut') {
    const list = args.modifiers as string[];
    if (!list.length || new Set(list).size !== list.length || list.some(m => !Object.hasOwn(modifiers, m)) ||
        (editKeys.includes(String(args.key)) && !list.includes('Control') && !list.includes('Meta')))
      throw new Error('Invalid shortcut modifiers');
  }
  if (name === 'dom_selection' && (!Number.isSafeInteger(args.start) || !Number.isSafeInteger(args.end) ||
      Number(args.start) < 0 || Number(args.end) < Number(args.start)))
    throw new Error('Invalid text selection');
  if (name === 'cdp_wheel' && (Math.abs(Number(args.deltaX)) > 4000 || Math.abs(Number(args.deltaY)) > 4000 ||
      (!args.deltaX && !args.deltaY))) throw new Error('Invalid wheel delta');
  if (name === 'cdp_type') {
    const value = String(args.value);
    if (!value || [...value].length > 256 || /[\x00-\x1f\x7f\u2028\u2029]/.test(value))
      throw new Error('Use 1–256 printable characters. For longer or multiline text use dom_fill.');
  }
}
