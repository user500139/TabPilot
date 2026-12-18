import type { BrowserTool } from './tools';

// Shared by the page kernel, the agent and the tool schemas. Activation tools
// can open a new tab or submit a change, and need interruptible preflight.
const effects = {
  dom_observe: 'read',
  cdp_find_clickables: 'read',
  dom_click: 'activation',
  dom_fill: 'write',
  dom_select: 'write',
  dom_navigate: 'write',
  dom_scroll: 'write',
  cdp_screenshot: 'read',
  cdp_inspect_control: 'read',
  cdp_move_slider: 'write',
  cdp_drag_relative: 'write',
  cdp_click: 'activation',
  cdp_drag: 'write',
  cdp_key: 'activation',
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
  return isActivationTool(name) && name !== 'cdp_key';
}

export function isWriteTool(name: string): boolean {
  return isBrowserTool(name) && effects[name] !== 'read';
}
