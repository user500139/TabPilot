import { scanTool, checkScanArgs } from './scan-tool';
import { defineTool } from '../tool-schema';
import { inputTools, checkInputArgs } from './input-tools';
import { isActivationTool, isWriteTool } from './effects';
export { isWriteTool } from './effects';

export type Args = Record<string, unknown>;
export type FillField = { ref: string; value: string };
const refPattern = /^r-[a-zA-Z0-9-]{8,80}$/;
const fillItem = {
  type: 'object' as const,
  properties: {
    ref: { type: 'string', description: 'Distinct current control ref' },
    value: { type: 'string', maxLength: 8192, description: 'Replacement text or exact observed option label/value' },
  },
  required: ['ref', 'value'],
  additionalProperties: false,
};

function checkFields(fields: unknown[]) {
  const refs = new Set<string>();
  for (const item of fields) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).length !== 2 || !Object.hasOwn(item, 'ref') || !Object.hasOwn(item, 'value'))
      throw new Error('Each field needs only ref and value');
    const { ref, value } = item as FillField;
    if (typeof ref !== 'string' || !refPattern.test(ref) || refs.has(ref))
      throw new Error('Each field needs a distinct current control ref');
    if (typeof value !== 'string' || value.length > fillItem.properties.value.maxLength)
      throw new Error('Invalid field value');
    refs.add(ref);
  }
}

type Parameter =
  | { type: 'string'; description: string; enum?: string[]; minLength?: number; maxLength?: number }
  | { type: 'number' | 'integer'; description: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description: string }
  | { type: 'array'; items: { type: 'string'; enum?: string[] } | typeof fillItem; minItems?: number; maxItems: number; description: string };
const ref: Parameter = {
  type: 'string',
  description: 'Control ref from a current DOM observation, e.g. r-…',
};
const snapshot: Parameter = {
  type: 'string',
  description: 'ID from the latest viewport, segment or cropped screenshot',
};
const coordinate = (description: string, minimum = 0): Parameter => ({ type: 'number', description, minimum });
const fraction = (description: string): Parameter => ({ type: 'number', description, minimum: 0, maximum: 1 });

export const keyCodes: Record<string, [string, number]> = {
  ArrowDown: ['ArrowDown', 40],
  ArrowUp: ['ArrowUp', 38],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39],
  Home: ['Home', 36],
  End: ['End', 35],
  Enter: ['Enter', 13],
  Escape: ['Escape', 27],
  Backspace: ['Backspace', 8],
  Space: [' ', 32],
  Tab: ['Tab', 9],
  Delete: ['Delete', 46],
  Insert: ['Insert', 45],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
};

function tool<Name extends string>(
  name: Name, description: string, properties: Record<string, Parameter> = {},
) {
  if (isActivationTool(name)) {
    properties = {
      ...properties,
      externalEffect: {
        type: 'boolean',
        description: 'True if this action can commit a change outside the current draft, e.g. send, pay, submit, save or delete. False for opening a view, reading history, searching or editing a draft. Cannot override browser checks or grant permission.',
      },
      confirmBeforeAction: {
        type: 'boolean',
        description: 'Set true only if the user explicitly asked to review this action before execution. Otherwise false.',
      },
    };
  }
  if (isWriteTool(name)) {
    properties = {
      ...properties,
      waitForText: {
        type: 'array',
        items: { type: 'string' },
        maxItems: name === 'dom_scan' || name === 'dom_fill_batch' ? 0 : 5,
        description: name === 'dom_scan' || name === 'dom_fill_batch' ? 'Always []. Verification is automatic.'
          : 'Wait up to 4 seconds for new text, e.g. a result, empty state or error. Use [] for immediate verification.',
      },
    };
  }
  return defineTool(name, description, properties);
}

export type ToolFactory = typeof tool;
export const browserTools = [
  tool(
    'dom_observe',
    'Read the selected page and obtain current control refs, values, links, structured tables (all rendered columns of visible rows) and scrollAreas targets. Call this first when a follow-up requires more page evidence. Historical refs and scroll targets expire between turns.',
  ),
  tool(
    'cdp_find_clickables',
    'When visible text has no matching control ref, check for JavaScript click listeners and return a fresh observation. Use only if ordinary observation missed the target.',
  ),
  tool('dom_click', 'Activate a visible control or follow a link using its observed ref.', { ref }),
  tool('dom_upload', 'Ask the user to choose local files in the panel for this observed native file input. No path or content arguments. Attaching can trigger immediate upload. Verify site status separately.', { ref }),
  tool('dom_fill_batch', 'Prefer one call for 2–20 independent visible text inputs, textareas and native single selects. Checks all before editing, applies in order and verifies the final values together. No clicks or submission. Excludes private fields and rich editors.', {
    fields: { type: 'array', items: fillItem, minItems: 2, maxItems: 20, description: 'Fields in execution order. Omit fields to preserve.' },
  }),
  tool('dom_fill', 'Enter plain text in one field or rich editor. Prefer dom_fill_batch for multiple independent fields. Keep real line breaks. Use replace for a new reply. Never append a duplicate after a failed edit.', {
    ref,
    value: { type: 'string', description: 'New field text' },
    mode: {
      type: 'string', enum: ['replace', 'append', 'insert'],
      description: 'replace the editable body, append at its end, or insert at an existing collapsed caret. Detected signatures and quotes are excluded.',
    },
  }),
  tool('dom_find', 'Search rendered controls and text across the document, including offscreen matches. Use dom_reveal on a match to get its current control ref.', {
    query: { type: 'string', description: 'Literal substring, empty for all matches' },
    role: { type: 'string', description: 'Exact role, control for any control, content for text nodes, or empty for both' },
    offset: { type: 'integer', minimum: 0, description: 'Start at 0, then use nextOffset' },
  }),
  tool('dom_reveal', 'Scroll to one result of the most recent dom_find. Inspect the resulting observation before interacting.', {
    match: { type: 'string', description: 'Match handle from dom_find' },
  }),
  tool('dom_read', 'Read beyond a clipped preview. Use nextOffset until null, without changing the page.', {
    kind: { type: 'string', enum: ['page','match','label','value','options'], description: 'page reads complete visible text, match reads a search result, others read controls' },
    source: { type: 'string', description: 'Empty for page, match ID for match, current control ref otherwise' },
    offset: { type: 'integer', minimum: 0, description: '0 or nextOffset from previous range' },
  }),
  tool('dom_wait', 'Wait for a condition, returning a fresh observation and explicit status. No click or retry.', {
    condition: { type: 'string', enum: ['text','textGone','visible','hidden','enabled','disabled','checked','unchecked','expanded','collapsed','value','url','urlChanged','tableChanged','cell','dialogOpen','dialogClosed','idle'], description: 'Condition on the current viewport, document URL or rendered table' },
    subject: { type: 'string', description: 'Control ref or exact label. For cell use table,row,column (one-based table, reported row and column indexes). For tableChanged use 1-based table number. Otherwise empty.' },
    expected: { type: 'string', description: 'Literal text or URL fragment to match, exact value for value and cell. Empty if unused.' },
    timeoutMs: { type: 'integer', minimum: 0, maximum: 15000, description: 'Milliseconds' },
  }),
  tool('dom_select_options', 'Select exact observed native options by zero-based index strings from dom_read options. For single select use replace.', {
    ref, indexes: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Option indexes. [] with replace clears a multi-select.' },
    mode: { type: 'string', enum: ['add','remove','replace'], description: 'Change to the selected set' },
  }),
  tool('dom_select', 'Select an unambiguous observed value or exact visible label. Adds to multi-selects.', {
    ref,
    value: { type: 'string', description: 'Option value or label' },
  }),
  tool(
    'dom_navigate',
    'Navigate the authorized tab to an exact same-origin HTTP(S) URL supplied by the user or observed in this conversation. Previously observed page URLs and link destinations are checked automatically. Do not guess a URL.',
    { url: { type: 'string', description: 'Exact known absolute URL' } },
  ),
  scanTool(tool),
  tool('dom_history', 'Use same-origin history or reload. Skip back/forward when page.history marks it false. A page can replace its own URL without adding history. Use dom_navigate with the exact earlier page URL to revisit it. Use return only for a child tab opened during this run.', {
    direction: { type: 'string', enum: ['back','forward','reload','return'], description: 'return switches to the parent tab' },
  }),
  tool('dom_scroll', 'Scroll a visible area and observe again. Get a fresh scrollAreas target each turn. Check moved and atLeft/atRight for x or atTop/atBottom for y.', {
    target: { type: 'string', description: 'Copy a target from scrollAreas: document for the whole page or s-… for an inner scroll area.' },
    axis: { type: 'string', enum: ['x', 'y'], description: 'x for horizontal (left/maxLeft), y for vertical (top/max).' },
    delta: { type: 'number', minimum: -4000, maximum: 4000, description: 'CSS pixels, positive for right/down, negative for left/up' },
  }),
  tool(
    'cdp_screenshot',
    'See the rendered viewport, including text and images that DOM observation may miss. The user controls masking. A readOnly image is usable for reading but has no snapshot ID for coordinate actions.',
  ),
  tool('cdp_crop', 'Read a detailed rectangle of the current viewport. Use CSS pixels from the top left. Returned click coordinates are local image pixels.', {
    x: coordinate('Left'), y: coordinate('Top'), width: coordinate('Width', 1), height: coordinate('Height', 1),
  }),
  tool('cdp_segment', 'Scroll a vertical area and capture the visible segment. Start at top 0, then pass data.action.segment.nextTop until null. Check actual positions for gaps. Use waitForText [].', {
    target: { type: 'string', description: 'document or a fresh scrollAreas target' },
    top: coordinate('Absolute vertical position in CSS pixels'),
    overlap: coordinate('Pixels to repeat at the next segment, e.g. 40'),
  }),
  tool(
    'cdp_inspect_control',
    'Inspect a cropped image of an observed canvas, slider or other visible control. Only use coordinates if a snapshot ID is returned. For a slider inspect its handle and tick positions, then use cdp_move_slider when detectedSlider is present, or cdp_drag_relative with the observed handle coordinates.',
    { ref },
  ),
  tool(
    'cdp_move_slider',
    'Move the visually detected handle on a cropped slider. First call cdp_inspect_control and verify its detectedSlider geometry. Provide a fraction of the visible track (0 = left/top, 1 = right/bottom); use the printed scale to work out the requested value.',
    { snapshot, fraction: fraction('Desired fraction along the detected visual track (0..1)') },
  ),
  tool(
    'cdp_drag_relative',
    'Drag from the visible handle to a target on the supplied screenshot. Each coordinate is a fraction (0 to 1) of that image. Prefer a cropped cdp_inspect_control image for a canvas or slider.',
    {
      snapshot,
      x: fraction('Start horizontal fraction'),
      y: fraction('Start vertical fraction'),
      endX: fraction('End horizontal fraction'),
      endY: fraction('End vertical fraction'),
    },
  ),
  tool('cdp_click', 'Click a point using image pixel coordinates from the named screenshot.', {
    snapshot,
    x: coordinate('Image pixel X'),
    y: coordinate('Image pixel Y'),
  }),
  tool('cdp_drag', 'Drag between two image pixel coordinates from the named screenshot.', {
    snapshot,
    x: coordinate('Start X'),
    y: coordinate('Start Y'),
    endX: coordinate('End X'),
    endY: coordinate('End Y'),
  }),
  tool('cdp_key', 'Focus an observed input or control and send a keyboard key.', {
    ref,
    key: {
      type: 'string',
      description: 'A single key',
      enum: Object.keys(keyCodes),
    },
  }),
  ...inputTools(tool, ref, snapshot, coordinate, Object.keys(keyCodes)),
  tool(
    'pw_read',
    'Use Playwright to inspect visibility and enabled state of an observed main-document control. For nested controls use DOM.',
    { ref },
  ),
  tool('pw_wait', 'Use Playwright to wait for a main-document control to become visible and enabled. For nested controls use dom_wait.', {
    ref,
  }),
  tool('pw_click', 'Use Playwright actionability checks to click an observed main-document control. Use dom_click for nested controls.', { ref }),
];

export type BrowserTool = typeof browserTools[number]['name'];
const byName = new Map<string, typeof browserTools[number]>(browserTools.map(tool => [tool.name, tool]));

export function checkArgs(name: string, args: Args): asserts name is BrowserTool {
  const schema = byName.get(name);
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args))
    throw new Error('Unsupported browser action');
  const { properties } = schema.parameters;
  if (Object.keys(args).some((k) => !Object.hasOwn(properties, k)))
    throw new Error('Invalid action arguments');
  for (const [k, property] of Object.entries(properties)) {
    if (!Object.hasOwn(args, k)) throw new Error('Invalid action parameter ' + k);
    const v = args[k];
    if (property.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error('Invalid action parameter ' + k);
      continue;
    }
    if (property.type === 'array') {
      if (!Array.isArray(v) || v.length > property.maxItems || v.length < (property.minItems ?? 0))
        throw new Error('Invalid action parameter ' + k);
      const { items } = property;
      if (items.type === 'object') checkFields(v);
      else if (v.some((s) => typeof s !== 'string' || !s.trim() || s.length > 250 ||
            (items.enum && !items.enum.includes(s))))
        throw new Error('Invalid action parameter ' + k);
      continue;
    }
    if (property.type === 'string') {
      if (typeof v !== 'string' || v.length > 8192 || (property.enum && !property.enum.includes(v)))
        throw new Error('Invalid action parameter ' + k);
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) ||
        (property.type === 'integer' && !Number.isSafeInteger(v)) ||
        (property.minimum !== undefined && v < property.minimum) ||
        (property.maximum !== undefined && v > property.maximum))
      throw new Error('Invalid action parameter ' + k);
  }
  if (name === 'dom_scan') checkScanArgs(args);
  if ('ref' in args && !refPattern.test(String(args.ref)))
    throw new Error('Invalid control ref');
  if ('target' in args && !/^(document|s-[a-f0-9]{24})$/.test(String(args.target)))
    throw new Error('Invalid scroll target');
  if (name === 'dom_wait') {
    const condition = String(args.condition), subject = String(args.subject);
    if (['text','textGone','url'].includes(condition) && !args.expected)
      throw new Error('请在 expected 指定要匹配的文字或地址片段');
    if (['visible','hidden','enabled','disabled','checked','unchecked','expanded','collapsed','value'].includes(condition)
        && !subject.trim()) throw new Error('请在 subject 指定控件编号或完整标签');
    if ((condition === 'cell' && !/^[1-9]\d*,[1-9]\d*,[1-9]\d*$/.test(subject)) ||
        (condition === 'tableChanged' && !/^[1-9]\d*$/.test(subject)))
      throw new Error('subject 必须为表格序号，cell 使用 表序号,行号,列号');
  }
  checkInputArgs(name, args);
}
