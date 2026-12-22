import type { BrowserTool } from './tools';

// Shared by the page kernel, the agent and the tool schemas. Activation tools
// can open a new tab or submit a change, and need interruptible preflight.
const effects = {
  dom_observe: 'read',
  cdp_find_clickables: 'read',
  dom_click: 'activation',
  dom_fill: 'write',
  dom_fill_batch: 'write',
  dom_upload: 'activation',
  dom_select: 'write',
  dom_select_options: 'write',
  dom_read: 'read',
  dom_find: 'read',
  dom_reveal: 'write',
  dom_wait: 'read',
  dom_navigate: 'write',
  dom_history: 'write',
  dom_scroll: 'write',
  dom_scan: 'write',
  cdp_screenshot: 'read',
  cdp_crop: 'read',
  cdp_segment: 'write',
  cdp_inspect_control: 'read',
  cdp_move_slider: 'write',
  cdp_drag_relative: 'write',
  cdp_click: 'activation',
  cdp_drag: 'write',
  cdp_key: 'activation',
  cdp_shortcut: 'activation',
  cdp_type: 'write',
  dom_selection: 'write',
  cdp_hover: 'write',
  cdp_wheel: 'write',
  cdp_double_click: 'activation',
  cdp_right_click: 'activation',
  cdp_dialog: 'activation',
  cdp_download: 'activation',
  pw_read: 'read',
  pw_wait: 'read',
  pw_click: 'activation',
} satisfies Record<BrowserTool, 'read' | 'write' | 'activation'>;

export function isBrowserTool(name: string): name is BrowserTool {
  return Object.hasOwn(effects, name);
}

export function isActivationTool(name: string): boolean {
  return isBrowserTool(name) && effects[name] === 'activation';
}

export function isClickTool(name: string): boolean {
  return isActivationTool(name) && name !== 'dom_upload' && name !== 'cdp_key' && name !== 'cdp_shortcut';
}

export function isWriteTool(name: string): boolean {
  return isBrowserTool(name) && effects[name] !== 'read';
}
