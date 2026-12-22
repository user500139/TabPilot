import { unknownResult, withInputGate, type BrowserResult } from './action';
import { command, detachDebugger, requirePlaywright, type HostRpc } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import type { ClickReceipt } from './page';
import { revokeSnapshot } from './screenshots';
import { keyCodes, type Args, type BrowserTool } from './tools';
import { modifiers } from './input-tools';

export async function executePlaywright(
  binding: Binding, name: Extract<BrowserTool, `pw_${string}`>, args: Args,
  hostRpc: HostRpc, approval: string | null, active: () => void,
): Promise<BrowserResult> {
  const connected = requirePlaywright(binding);
  const check = () => { active(); connected(); };
  const request = async (op: string) => {
    check();
    try {
      const { tabId, origin, marker } = binding;
      return await hostRpc('pw.action', { tabId, origin, marker, ref: args.ref, op });
    } catch (error) {
      if (error instanceof BrowserActionError) throw error;
      const code = (error as { code?: string } | null)?.code;
      if (code === 'WRONG_DOCUMENT')
        throw new BrowserActionError('permission', '桥接选择的标签与授权页不符');
      if (code === 'TARGET_UNAVAILABLE')
        throw new BrowserActionError('needs_observation', '控件状态已变化，请重新观察');
      if (op === 'click' && (!code || code === 'OUTCOME_UNKNOWN')) throw unknownResult();
      throw new BrowserActionError('unavailable', error instanceof Error ? error.message : 'Playwright 连接不可用');
    }
  };

  await detachDebugger(binding);
  check();
  await page(binding, 'check', args, approval);
  if (name !== 'pw_click')
    return { summary: 'Playwright 已检查控件状态', data: await request(name.slice(3)) };

  // Check the document on this connection before arming a single click.
  await request('read');
  check();
  const data = await withInputGate(binding, 'arm_gate', args, approval, () => request('click'));
  return { summary: 'Playwright 已点击，请核对页面结果', data };
}

async function dispatchKey(tabId: number, payload: object, down: object = {}) {
  await command(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...payload, ...down });
  await command(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
}

async function sendKey(tabId: number, args: Args) {
  const base = String(args.key);
  const mask = ((args.modifiers ?? []) as (keyof typeof modifiers)[]).reduce((sum, m) => sum | modifiers[m], 0);
  const letter = /^[A-Z]$/.test(base);
  const [key, vk] = letter
    ? [mask & modifiers.Shift ? base : base.toLowerCase(), base.charCodeAt(0)] : keyCodes[base]!;
  const payload = {
    key, code: letter ? 'Key' + base : base, modifiers: mask, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
  };
  // CDP accepts the complete modifier mask on both events. Avoid sticking a
  // modifier down if the key navigates away or the debugger disconnects.
  await dispatchKey(tabId, payload, {
    ...(base === 'Enter' && { text: '\r' }),
    ...(base === 'Space' && { text: ' ' }),
    ...(base === 'A' && (mask === modifiers.Control || mask === modifiers.Meta) && { commands: ['selectAll'] }),
  });
}

async function typeText(binding: Binding, args: Args, active: () => void): Promise<BrowserResult> {
  active();
  await page(binding, 'begin_edit', args);
  let count = 0;
  try {
    revokeSnapshot(binding);
    for (const text of String(args.value)) {
      active();
      // A site may dismiss suggestions, replace the field or move focus in
      // response to one character. Do not send the remaining text elsewhere.
      const progress = await page<{ count: number; status: string } | null>(binding, 'type_progress');
      if (progress?.status !== 'input_unchanged' || progress.count !== count)
        throw new BrowserActionError('edit_unverified', '输入已中断，内容、焦点或选区已变化，请核对已输入的部分');
      active();
      const letter = /^[a-z]$/i.test(text), digit = /^[0-9]$/.test(text);
      const code = letter ? 'Key' + text.toUpperCase() : digit ? 'Digit' + text : text === ' ' ? 'Space' : '';
      const vk = code ? text.toUpperCase().charCodeAt(0) : 0;
      await dispatchKey(binding.tabId, {
        key: text, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        modifiers: /^[A-Z]$/.test(text) ? modifiers.Shift : 0,
      }, { text });
      count++;
    }
    if (await page(binding, 'edit_status') !== 'matched')
      throw new BrowserActionError('edit_unverified', '逐字输入后的值与请求不符，请核对页面');
    return { summary: '已逐字输入并核对结果', data: { dispatched: true, verified: true } };
  } catch (error) {
    if (error instanceof BrowserActionError && ['cancelled', 'edit_unverified'].includes(error.code)) throw error;
    throw unknownResult();
  } finally {
    await page(binding, 'end_edit').catch(() => {});
  }
}

async function sendMouse(binding: Binding, args: Args, approval: string | null, active: () => void) {
  const x = Number(args.x), y = Number(args.y);
  const endX = Number(args.endX ?? x), endY = Number(args.endY ?? y);
  const send = (params: object) => command(binding.tabId, 'Input.dispatchMouseEvent', params);
  if (args.action === 'cdp_hover') return send({ type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  if (args.action === 'cdp_wheel') {
    await send({ type: 'mouseWheel', x, y, deltaX: args.deltaX, deltaY: args.deltaY });
    // The compositor applies wheel scrolling asynchronously.
    await new Promise(resolve => setTimeout(resolve, 75));
    return;
  }
  const button = args.action === 'cdp_right_click' ? 'right' : 'left';
  const buttons = button === 'right' ? 2 : 1;
  const press = async (clickCount: number) => {
    await send({ type: 'mousePressed', x, y, button, buttons, clickCount });
    try {
      if (args.action === 'cdp_drag') {
        for (let i = 1; i <= 6; i++)
          await send({ type: 'mouseMoved', x: x + ((endX - x) * i) / 6,
            y: y + ((endY - y) * i) / 6, button, buttons });
      }
    } finally {
      await send({ type: 'mouseReleased', x: endX, y: endY, button, buttons: 0, clickCount });
    }
  };
  await press(1);
  if (args.action === 'cdp_double_click') {
    // The first click may have navigated, replaced the target or opened a
    // dialog. Revalidate before a second press at the original coordinates.
    active();
    await page(binding, 'check', args, approval);
    active();
    await press(2);
  }
}

export async function executeInput(
  binding: Binding, args: Args, approval: string | null, active: () => void, expectedRef?: string,
): Promise<BrowserResult> {
  const click = ['cdp_click', 'cdp_right_click', 'cdp_double_click'].includes(String(args.action));
  const keyboard = args.action === 'cdp_key' || args.action === 'cdp_shortcut';
  const dispatch = async () => {
    active();
    // This is the last cancellable point. Once input starts it may already
    // have reached the page, even if the debugger disconnects mid-gesture.
    revokeSnapshot(binding);
    try {
      if (keyboard) await sendKey(binding.tabId, args);
      else await sendMouse(binding, args, approval, active);
    } catch {
      throw unknownResult();
    }
    const receipt = click
      ? await page<ClickReceipt>(binding, 'read_click').catch(() => ({ delivery: 'unverified' } as const))
      : undefined;
    return { summary: '已发送浏览器输入事件，请观察实际结果', data: { dispatched: true }, receipt };
  };

  // Revalidate after attachment, which can resize the viewport. Focus handlers
  // may also change the control, so arm the key gate only after they have run.
  if (click)
    return withInputGate(binding, 'arm_click', { ...args, expectedRef }, approval, dispatch);
  await page(binding, 'check', args, approval);
  if (args.action === 'cdp_drag' || args.action === 'cdp_hover' || args.action === 'cdp_wheel') return dispatch();
  if (!keyboard && args.action !== 'cdp_type') throw new Error('Unsupported CDP input');
  active();
  await page(binding, 'focus', args, approval);
  active();
  if (args.action === 'cdp_type') return typeText(binding, args, active);
  return withInputGate(binding, 'arm_gate', args, approval, dispatch);
}
