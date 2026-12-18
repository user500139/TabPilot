import { unknownResult, withInputGate, type BrowserResult } from './action';
import { command, detachDebugger, requirePlaywright, type HostRpc } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import type { ClickReceipt } from './page';
import { revokeSnapshot } from './screenshots';
import { keyCodes, type Args, type BrowserTool } from './tools';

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

async function sendKey(tabId: number, code: string) {
  const [key, vk] = keyCodes[code]!;
  const payload = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  // Chromium needs the key's text for Enter's native form activation.
  await command(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyDown', ...payload, ...(code === 'Enter' && { text: '\r' }),
  });
  await command(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
}

async function sendMouse(tabId: number, args: Args) {
  const x = Number(args.x), y = Number(args.y);
  const endX = Number(args.endX ?? x), endY = Number(args.endY ?? y);
  const mouse = (type: string, x: number, y: number) =>
    command(tabId, 'Input.dispatchMouseEvent', {
      type, x, y, button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  await mouse('mousePressed', x, y);
  if (args.action === 'cdp_drag') {
    for (let i = 1; i <= 6; i++)
      await mouse('mouseMoved', x + ((endX - x) * i) / 6, y + ((endY - y) * i) / 6);
  }
  await mouse('mouseReleased', endX, endY);
}

export async function executeInput(
  binding: Binding, args: Args, approval: string | null, active: () => void, expectedRef?: string,
): Promise<BrowserResult> {
  const dispatch = async () => {
    active();
    // This is the last cancellable point. Once input starts it may already
    // have reached the page, even if the debugger disconnects mid-gesture.
    revokeSnapshot(binding);
    try {
      if (args.action === 'cdp_key') await sendKey(binding.tabId, String(args.key));
      else await sendMouse(binding.tabId, args);
    } catch {
      throw unknownResult();
    }
    const receipt = args.action === 'cdp_click'
      ? await page<ClickReceipt>(binding, 'read_click').catch(() => ({ delivery: 'unverified' } as const))
      : undefined;
    return { summary: '已发送浏览器输入事件，请观察实际结果', data: { dispatched: true }, receipt };
  };

  // Revalidate after attachment, which can resize the viewport. Focus handlers
  // may also change the control, so arm the key gate only after they have run.
  if (args.action === 'cdp_click')
    return withInputGate(binding, 'arm_click', { ...args, expectedRef }, approval, dispatch);
  await page(binding, 'check', args, approval);
  if (args.action === 'cdp_drag') return dispatch();
  if (args.action !== 'cdp_key') throw new Error('Unsupported CDP input');
  active();
  await page(binding, 'focus', args, approval);
  active();
  return withInputGate(binding, 'arm_gate', args, approval, dispatch);
}
