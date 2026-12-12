import { pageKernel, type KernelReply, type ClickTarget, type PageObservation, type Screen } from './page';
import { detectSlider, type Slider } from './slider';
import { checkArgs, type Args } from './tools';

export { browserTools, isWriteTool } from './tools';
export type { PageObservation, Control } from './page';

export interface Binding {
  tabId: number;
  documentId: string;
  marker: string;
  origin: string;
}
export type HostRpc = (method: string, args: Record<string, unknown>) => Promise<unknown>;
export interface BrowserResult {
  summary: string;
  data?: unknown;
  image?: string;
}
export class BrowserActionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserActionError';
  }
}
interface Snapshot extends Screen {
  id: string;
  imageWidth: number;
  imageHeight: number;
  slider?: Slider;
  cropRef?: string;
}
const snapshots = new Map<string, Snapshot>();
const playwrightBindings = new Set<string>();
const connectingPlaywright = new Set<string>();
const debuggerOwners = new Map<number, string>();
let monitoringDetach = false;

async function detachDebugger(binding: Binding) {
  if (debuggerOwners.get(binding.tabId) !== binding.marker) return;
  debuggerOwners.delete(binding.tabId);
  await chrome.debugger.detach({ tabId: binding.tabId }).catch(() => {});
}

async function run<T>(
  tabId: number,
  documentId: string | null,
  origin: string | null,
  op: string,
  marker: string,
  args: Args = {},
  approved: string | null = null,
) {
  let rows: chrome.scripting.InjectionResult<KernelReply>[];
  try {
    rows = await chrome.scripting.executeScript({
      // Select the live main frame every time. An old document ID may still exist in the back/forward cache.
      // The page kernel validates its isolated-world marker synchronously before every operation.
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: pageKernel,
      args: [op, marker, { ...args, __expectedOrigin: origin }, approved],
    });
  } catch {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new BrowserActionError('permission', '授权标签页已关闭');
    }
    const current = tab.url ? new URL(tab.url).origin : null;
    if (origin && current && current !== origin)
      throw new BrowserActionError('origin_changed', '页面已跨源，请在目标网页重新发送任务');
    if (documentId && current === origin)
      throw new BrowserActionError('stale_document', '原文档已离开，请重新绑定当前文档');
    throw new BrowserActionError('permission', '无法访问当前网页，请检查 Chrome 为 Tab Pilot 设置的网站访问权限');
  }
  const row = rows.find((r) => r.frameId === 0);
  if (!row?.result) throw new BrowserActionError('stale_document', '原文档已离开');
  if (!row.result.ok) throw new BrowserActionError(row.result.code, row.result.message);
  if (documentId !== null && row.documentId !== documentId)
    throw new BrowserActionError('stale_document', '原文档已离开');
  return { id: row.documentId, data: row.result.data as T };
}

export async function bindTab(tabId: number, expectedOrigin?: string): Promise<Binding> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !/^https?:\/\//.test(tab.url))
    throw new BrowserActionError('permission', '请打开普通 HTTP/HTTPS 网页后发送任务');
  const origin = new URL(tab.url).origin;
  if (expectedOrigin && expectedOrigin !== origin)
    throw new BrowserActionError('origin_changed', '请在目标网页重新发送任务');
  const marker = crypto.randomUUID();
  const { id, data } = await run<{ origin: string }>(tabId, null, null, 'bind', marker, {
    expectedOrigin: origin,
  });
  if (!id || data.origin !== origin)
    throw new BrowserActionError('origin_changed', '接入期间页面已跳转，请在目标网页重新发送任务');
  return { tabId, marker, documentId: id, origin };
}

async function page<T>(binding: Binding, op: string, args: Args = {}, approved: string | null = null) {
  return (await run<T>(binding.tabId, binding.documentId, binding.origin, op, binding.marker, args, approved))
    .data;
}
export function observe(binding: Binding): Promise<PageObservation> {
  return page(binding, 'observe');
}
export async function pageRevision(binding: Binding): Promise<string | undefined> {
  try {
    return await page<string>(binding, 'revision');
  } catch (e) {
    // The full observation path rebinds same-origin navigations and rechecks access.
    if (e instanceof BrowserActionError && e.code === 'stale_document') return undefined;
    throw e;
  }
}

function normalized(binding: Binding, name: string, args: Args): Args {
  checkArgs(name, args);
  if (!('snapshot' in args)) return { ...args, action: name };
  const shot = snapshots.get(binding.marker);
  if (!shot || shot.id !== args.snapshot)
    throw new BrowserActionError('needs_observation', '请重新截图后再使用坐标');
  let relative = name === 'cdp_drag_relative';
  if (name === 'cdp_move_slider') {
    const f = Number(args.fraction),
      g = shot.slider;
    if (!g || f < 0 || f > 1)
      throw new BrowserActionError(
        'needs_observation',
        '当前截图未识别出唯一轨道和手柄，或超出 0..1 范围。可重新观察控件后手动指定拖动坐标',
      );
    const end = g.start + (g.end - g.start) * f;
    args = {
      x: g.handle.x,
      y: g.handle.y,
      endX: g.axis === 'horizontal' ? end : g.handle.x,
      endY: g.axis === 'vertical' ? end : g.handle.y,
    };
    relative = true;
  }
  const coords: Args = { action: relative ? 'cdp_drag' : name, stamp: shot.stamp };
  if (args.confirmBeforeAction === true) coords.confirmBeforeAction = true;
  for (const k of ['x', 'y', 'endX', 'endY']) {
    if (!(k in args)) continue;
    const horizontal = k === 'x' || k === 'endX',
      n = Number(args[k]);
    const pixels = horizontal ? shot.imageWidth : shot.imageHeight;
    if (n < 0 || (relative ? n > 1 : n >= pixels))
      throw new BrowserActionError('needs_observation', '坐标在截图范围之外');
    const fraction = relative ? Math.min(n, (pixels - 0.5) / pixels) : n / pixels;
    coords[k] =
      (horizontal ? shot.crop.x : shot.crop.y) + fraction * (horizontal ? shot.crop.w : shot.crop.h);
  }
  return coords;
}

export async function prepareAction(
  binding: Binding,
  name: string,
  args: Args,
): Promise<{
  confirmation: string | null;
  submissionKeyMaterial?: string;
  clickTarget?: ClickTarget;
}> {
  return page(binding, 'prepare', normalized(binding, name, args));
}

export async function playwrightReady(binding: Binding, hostRpc: HostRpc) {
  if (!playwrightBindings.has(binding.marker) || connectingPlaywright.has(binding.marker)) return false;
  const status = await hostRpc('pw.status', { ...binding }).catch(() => null);
  const ready = (status as { ready?: boolean } | null)?.ready === true;
  if (!ready) playwrightBindings.delete(binding.marker);
  return ready;
}

export async function connectPlaywright(binding: Binding, hostRpc: HostRpc) {
  if (connectingPlaywright.has(binding.marker)) throw new Error('Playwright 正在连接');
  connectingPlaywright.add(binding.marker);
  playwrightBindings.add(binding.marker);
  try {
    await page(binding, 'revision');
    await detachDebugger(binding);
    if (!playwrightBindings.has(binding.marker)) throw new Error('Playwright 连接已取消');
    const status = await hostRpc('pw.connect', { ...binding });
    if (!(status as { ready?: boolean })?.ready || !playwrightBindings.has(binding.marker))
      throw new Error('Playwright 连接已取消');
  } catch (error) {
    playwrightBindings.delete(binding.marker);
    throw error;
  } finally {
    connectingPlaywright.delete(binding.marker);
  }
}

export async function releasePlaywright(binding: Binding, hostRpc: HostRpc) {
  if (!playwrightBindings.has(binding.marker)) return;
  playwrightBindings.delete(binding.marker);
  await hostRpc('pw.release', { marker: binding.marker });
}
export async function releaseBrowser(binding: Binding, hostRpc: HostRpc, keepPlaywright = false) {
  snapshots.delete(binding.marker);
  await detachDebugger(binding);
  if (playwrightBindings.has(binding.marker)) {
    await page(binding, 'revoke_gate').catch(() => {});
    if (!keepPlaywright) await releasePlaywright(binding, hostRpc);
  }
}
const command = <T>(tabId: number, method: string, params?: object) =>
  chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;

async function withDebugger<T>(
  binding: Binding,
  hostRpc: HostRpc,
  retain: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  await releasePlaywright(binding, hostRpc);
  if (!monitoringDetach) {
    chrome.debugger.onDetach.addListener((target) => {
      if (target.tabId !== undefined) debuggerOwners.delete(target.tabId);
    });
    monitoringDetach = true;
  }
  if (debuggerOwners.get(binding.tabId) !== binding.marker) {
    if (debuggerOwners.has(binding.tabId))
      throw new BrowserActionError('unavailable', '标签页已有另一个任务连接');
    try {
      await chrome.debugger.attach({ tabId: binding.tabId }, '1.3');
    } catch {
      throw new BrowserActionError(
        'unavailable',
        'CDP 无法连接当前标签页，请检查调试窗口或其他执行器是否占用',
      );
    }
    debuggerOwners.set(binding.tabId, binding.marker);
  }
  let keep = false;
  try {
    const result = await fn();
    // Keep the debugger attached while the model examines its image. The debugger infobar can resize a headed window.
    keep = retain;
    return result;
  } finally {
    if (!keep) await detachDebugger(binding);
  }
}

async function makeScreenshot(binding: Binding, cropRef?: string, retry = true): Promise<BrowserResult> {
  const target = cropRef ? { cropRef } : {};
  const before = await page<Screen>(binding, 'screen', target);
  type View = {
    pageX: number;
    pageY: number;
    clientWidth: number;
    clientHeight: number;
    scale: number;
    zoom?: number;
  };
  const { visualViewport: dip, cssVisualViewport: css } = await command<{
    visualViewport: View;
    cssVisualViewport: View;
  }>(binding.tabId, 'Page.getLayoutMetrics');
  const zoom = css.zoom || dip.clientWidth / css.clientWidth || 1;
  const raw = await command<{ data: string }>(binding.tabId, 'Page.captureScreenshot', {
    format: 'jpeg',
    quality: 82,
    captureBeyondViewport: true,
    clip: {
      x: dip.pageX,
      y: dip.pageY,
      width: before.width * zoom,
      height: before.height * zoom,
      scale: 1,
    },
  });
  const after = await page<Screen>(binding, 'screen', target);
  if (before.stamp !== after.stamp || JSON.stringify(before.crop) !== JSON.stringify(after.crop)) {
    // The first capture on a debugger attachment can settle the viewport to the real Chrome window.
    // Discard the old image and repeat the privacy/layout checks against the new viewport.
    if (retry) return makeScreenshot(binding, cropRef, false);
    throw new BrowserActionError('needs_observation', '截图时页面变化，请重新观察');
  }
  const bytes = Uint8Array.from(atob(raw.data), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const crop = before.crop,
    dx = bitmap.width / before.width,
    dy = bitmap.height / before.height;
  const w = crop.w * dx,
    h = crop.h * dy,
    scale = Math.min(1, 1600 / Math.max(w, h));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new BrowserActionError('privacy', '无法处理截图');
  }
  try {
    ctx.drawImage(bitmap, crop.x * dx, crop.y * dy, w, h, 0, 0, canvas.width, canvas.height);
  } finally {
    bitmap.close();
  }
  ctx.fillStyle = '#292929';
  const sx = canvas.width / crop.w,
    sy = canvas.height / crop.h;
  for (const r of before.masks)
    ctx.fillRect(
      Math.floor((r.x - crop.x) * sx),
      Math.floor((r.y - crop.y) * sy),
      Math.ceil(r.w * sx) + 2,
      Math.ceil(r.h * sy) + 2,
    );
  let slider: Slider | undefined;
  if (cropRef && before.controls.some((c) => c.ref === cropRef)) {
    const k = Math.min(1, 500 / Math.max(canvas.width, canvas.height));
    const sample = new OffscreenCanvas(
      Math.max(1, Math.round(canvas.width * k)),
      Math.max(1, Math.round(canvas.height * k)),
    );
    const sc = sample.getContext('2d');
    if (sc) {
      sc.drawImage(canvas, 0, 0, sample.width, sample.height);
      slider = detectSlider(
        sample.width,
        sample.height,
        sc.getImageData(0, 0, sample.width, sample.height).data,
      );
    }
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
  const data = new Uint8Array(await blob.arrayBuffer());
  const parts: string[] = [];
  for (let i = 0; i < data.length; i += 16384)
    parts.push(String.fromCharCode(...data.subarray(i, i + 16384)));
  const id = crypto.randomUUID();
  snapshots.set(binding.marker, {
    ...before,
    id,
    slider,
    cropRef,
    imageWidth: canvas.width,
    imageHeight: canvas.height,
  });
  const controls = before.controls
    .filter((c) => !cropRef || c.ref === cropRef)
    .map((c) => ({
      ref: c.ref,
      label: c.label,
      imageBounds: {
        x: (c.rect.x - crop.x) * sx,
        y: (c.rect.y - crop.y) * sy,
        width: c.rect.w * sx,
        height: c.rect.h * sy,
      },
    }));
  return {
    summary: cropRef
      ? '当前控件的局部截图，可用 cdp_drag_relative 从手柄拖至目标刻度'
      : '当前视口截图，坐标单位为图像像素',
    image: 'data:image/jpeg;base64,' + btoa(parts.join('')),
    data: {
      snapshot: id,
      imageWidth: canvas.width,
      imageHeight: canvas.height,
      cropCss: crop,
      controls,
      ...(slider ? { detectedSlider: slider } : {}),
      viewport: { width: before.width, height: before.height },
    },
  };
}
const keys: Record<string, [string, number]> = {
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
};

async function navigate(binding: Binding, url: string, active: () => void): Promise<BrowserResult> {
  const identity = async () => {
    const [row] = await chrome.scripting.executeScript({
      target: { tabId: binding.tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: () => ({ href: location.href, status: document.readyState }),
    });
    return row?.result ? { id: row.documentId, ...row.result } : undefined;
  };
  const before = await identity();
  if (before?.id !== binding.documentId)
    throw new BrowserActionError('stale_document', '导航前目标文档已变化');
  if (!before || new URL(before.href).origin !== binding.origin || new URL(url).origin !== binding.origin)
    throw new BrowserActionError('origin_changed', '目标站点需要重新授权');
  if (new URL(url).href === before.href && before.status !== 'loading')
    return { summary: '当前文档已位于目标地址', data: { dispatched: false } };
  const samePage = before.href.split('#')[0] === url.split('#')[0];
  active();
  await chrome.tabs.update(binding.tabId, { url });
  const deadline = Date.now() + 12000;
  do {
    active();
    try {
      const current = await identity();
      if (current && new URL(current.href).origin !== binding.origin)
        throw new BrowserActionError('origin_changed', '导航已跳转到其他站点，请重新授权');
      // tabs.update can resolve while Chrome still exposes the previous document.
      if (
        current &&
        current.status !== 'loading' &&
        (current.id !== before.id || (samePage && current.href === url))
      )
        return { summary: '目标文档已加载，请根据页面内容核对结果', data: { dispatched: true } };
    } catch (e) {
      if (e instanceof BrowserActionError) throw e;
      const tab = await chrome.tabs.get(binding.tabId).catch(() => undefined);
      if (
        !tab ||
        (!tab.url && tab.status === 'complete') ||
        (tab.url && new URL(tab.url).origin !== binding.origin)
      )
        throw new BrowserActionError('origin_changed', '跳转后的页面需要重新授权');
    }
    await new Promise((resolve) => setTimeout(resolve, 70));
  } while (Date.now() < deadline);
  throw unknownResult();
}

const unknownResult = () =>
  new BrowserActionError('unknown_result', '操作可能已发出，结果待核对，请先观察页面或查询回执');
export async function executeAction(
  binding: Binding,
  name: string,
  args: Args,
  hostRpc: HostRpc,
  approval?: string | null,
  signal?: AbortSignal,
): Promise<BrowserResult> {
  const active = () => {
    if (signal?.aborted) throw new BrowserActionError('cancelled', '任务已停止');
  };
  active();
  let a = normalized(binding, name, args);
  const confirmed = approval ?? null;
  if (!name.startsWith('cdp_')) await detachDebugger(binding);
  await page(binding, 'check', a, confirmed);
  active();
  if (name === 'dom_navigate') return navigate(binding, String(a.url), active);
  if (name === 'dom_observe') return { summary: '已观察当前文档', data: await observe(binding) };
  if (name.startsWith('dom_')) {
    try {
      return {
        summary: '已执行网页操作，请核对页面结果',
        data: await page(binding, 'execute', a, confirmed),
      };
    } catch (e) {
      if (
        e instanceof BrowserActionError &&
        ['permission', 'origin_changed', 'stale_document', 'page_error'].includes(e.code)
      )
        throw unknownResult();
      throw e;
    }
  }
  if (name.startsWith('pw_')) {
    if (!playwrightBindings.has(binding.marker))
      throw new BrowserActionError('unavailable', 'Playwright 尚未连接当前授权页');
    const op = name.slice(3);
    const params = { tabId: binding.tabId, origin: binding.origin, marker: binding.marker, ref: a.ref };
    let sendingClick = false;
    try {
      if (op === 'click') {
        // Check the document on the existing connection before arming the click gate.
        await hostRpc('pw.action', { ...params, op: 'read' });
        active();
        if (!playwrightBindings.has(binding.marker)) throw new BrowserActionError('cancelled', '操作已取消');
        await page(binding, 'arm_gate', a, confirmed);
        active();
        if (!playwrightBindings.has(binding.marker)) throw new BrowserActionError('cancelled', '操作已取消');
        sendingClick = true;
      }
      const status = await hostRpc('pw.action', { ...params, op });
      return {
        summary: op === 'click' ? 'Playwright 已点击，请核对页面结果' : 'Playwright 已检查控件状态',
        data: status,
      };
    } catch (e) {
      if (e instanceof BrowserActionError) throw e;
      const code = (e as { code?: string } | null)?.code;
      if (code === 'WRONG_DOCUMENT') throw new BrowserActionError('permission', '桥接选择的标签与授权页不符');
      if (code === 'TARGET_UNAVAILABLE')
        throw new BrowserActionError('needs_observation', '控件状态已变化，请重新观察');
      if (sendingClick && (!code || code === 'OUTCOME_UNKNOWN')) throw unknownResult();
      throw new BrowserActionError('unavailable', e instanceof Error ? e.message : 'Playwright 连接不可用');
    } finally {
      if (sendingClick)
        await page(binding, 'clear_gate').catch((e) => {
          if (e instanceof BrowserActionError && e.code === 'confirmation') throw e;
        });
    }
  }
  const takingScreenshot = name === 'cdp_screenshot' || name === 'cdp_inspect_control';
  return withDebugger(binding, hostRpc, takingScreenshot, async () => {
    active();
    if (takingScreenshot)
      return makeScreenshot(binding, name === 'cdp_inspect_control' ? String(a.ref) : undefined);
    if (name === 'cdp_move_slider') {
      // Canvas pixels can change without a DOM mutation; derive the actual starting point again before dispatch.
      const previous = snapshots.get(binding.marker)!;
      await page(binding, 'check', a, confirmed);
      await makeScreenshot(binding, previous.cropRef);
      const latest = snapshots.get(binding.marker)!;
      if (latest.stamp !== previous.stamp || latest.slider?.axis !== previous.slider?.axis)
        throw new BrowserActionError('needs_observation', '控件位置或轨道已变化，请重新观察');
      a = normalized(binding, name, { ...args, snapshot: latest.id });
    }
    // Revalidate after attaching; attachment can change the viewport or current document.
    await page(binding, 'check', a, confirmed);
    active();
    let dispatched = false;
    try {
      if (name === 'cdp_key') {
        await page(binding, 'focus', a, confirmed);
        active();
        const keyName = String(a.key),
          [key, vk] = keys[keyName]!;
        const payload = { key, code: keyName, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        dispatched = true;
        await command(binding.tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...payload });
        await command(binding.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
      } else {
        const x = Number(a.x),
          y = Number(a.y),
          endX = Number(a.endX ?? x),
          endY = Number(a.endY ?? y);
        const mouse = (type: string, px: number, py: number, down: boolean) =>
          command(binding.tabId, 'Input.dispatchMouseEvent', {
            type,
            x: px,
            y: py,
            button: 'left',
            buttons: down ? 1 : 0,
            clickCount: type === 'mouseMoved' ? 0 : 1,
          });
        dispatched = true;
        await mouse('mousePressed', x, y, true);
        if (a.action === 'cdp_drag')
          for (let i = 1; i <= 6; i++)
            await mouse('mouseMoved', x + ((endX - x) * i) / 6, y + ((endY - y) * i) / 6, true);
        await mouse('mouseReleased', endX, endY, false);
      }
      snapshots.delete(binding.marker);
      return { summary: '已发送浏览器输入事件，请观察实际结果', data: { dispatched: true } };
    } catch (e) {
      if (dispatched) throw unknownResult();
      throw e;
    }
  });
}
