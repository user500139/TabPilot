import type { BrowserResult } from './action';
import { command } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import type { Screen } from './page';
import { detectSlider, type Slider } from './slider';
import type { Args, BrowserTool } from './tools';

interface Snapshot extends Pick<Screen, 'stamp' | 'crop'> {
  id: string;
  imageWidth: number;
  imageHeight: number;
  slider?: Slider;
  cropRef?: string;
}
const snapshots = new Map<string, Snapshot>();

export function revokeSnapshot(binding: Binding) {
  snapshots.delete(binding.marker);
}

function snapshotFor(binding: Binding, id: unknown) {
  const shot = snapshots.get(binding.marker);
  if (!shot || shot.id !== id)
    throw new BrowserActionError('needs_observation', '请重新截图后再使用坐标');
  return shot;
}

export function normalizeAction(binding: Binding, name: BrowserTool, args: Args): Args {
  if (!Object.hasOwn(args, 'snapshot')) return { ...args, action: name };
  const shot = snapshotFor(binding, args.snapshot);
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
  if (args.externalEffect === true) coords.externalEffect = true;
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

async function captureFrame(binding: Binding, before: Screen) {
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
  return command<{ data: string }>(binding.tabId, 'Page.captureScreenshot', {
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
}

function screenChange(a: Screen, b: Screen) {
  if (a.width !== b.width || a.height !== b.height) return '浏览器视口尺寸变化';
  if (JSON.stringify(a.masks) !== JSON.stringify(b.masks)) return '敏感内容遮罩变化';
  if (a.geometry !== b.geometry || JSON.stringify(a.crop) !== JSON.stringify(b.crop))
    return '滚动位置、缩放或控件布局变化';
  if (a.stamp !== b.stamp) return '页面内容或属性变化';
}

async function captureScreen(
  binding: Binding, cropRef: string | undefined, active: () => void, rawScreenshots: boolean,
) {
  const target = { cropRef, allowReadOnly: rawScreenshots };
  const deadline = performance.now() + 1200;
  let previous = await page<Screen>(binding, 'screen', target);
  let reason;
  // A changing page can still be read. Only issue coordinates when all samples
  // agree. Masked captures must also establish that the masks cover this frame.
  for (let checks = 0, captures = 0; checks < 8 && captures < 4; checks++) {
    if (checks && performance.now() + 50 > deadline) break;
    active();
    const before = await page<Screen>(binding, 'screen', { ...target, waitForSample: true });
    active();
    const priorChange = screenChange(previous, before);
    if (priorChange && !rawScreenshots) {
      reason = priorChange;
      previous = before;
      continue;
    }
    captures++;
    const raw = await captureFrame(binding, before);
    active();
    const after = await page<Screen>(binding, 'screen', target);
    reason = screenChange(before, after);
    // The capture must still depict the requested viewport or control. A
    // navigation or document replacement fails the page() checks on both sides.
    if (!reason || (rawScreenshots && before.width === after.width && before.height === after.height &&
        (!cropRef || JSON.stringify(before.crop) === JSON.stringify(after.crop)))) {
      const readOnlyReason = before.readOnlyReason || after.readOnlyReason || previous.readOnlyReason ||
        reason || priorChange;
      return { before, raw, readOnlyReason };
    }
    previous = after;
  }
  throw new BrowserActionError('needs_observation', '截图时' + reason + '，请重新观察或使用 DOM 控件');
}

export async function makeScreenshot(
  binding: Binding, cropRef: string | undefined, active: () => void, rawScreenshots: boolean,
): Promise<BrowserResult> {
  active();
  revokeSnapshot(binding);
  const { before, raw, readOnlyReason } = await captureScreen(binding, cropRef, active, rawScreenshots);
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
  for (const r of rawScreenshots ? [] : before.masks)
    ctx.fillRect(
      Math.floor((r.x - crop.x) * sx),
      Math.floor((r.y - crop.y) * sy),
      Math.ceil(r.w * sx) + 2,
      Math.ceil(r.h * sy) + 2,
    );
  let slider: Slider | undefined;
  if (!readOnlyReason && cropRef && before.controls.some((c) => c.ref === cropRef)) {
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
  const id = readOnlyReason ? undefined : crypto.randomUUID();
  active();
  if (id) snapshots.set(binding.marker, {
    stamp: before.stamp, crop: before.crop,
    id,
    slider,
    cropRef,
    imageWidth: canvas.width,
    imageHeight: canvas.height,
  });
  const controls = readOnlyReason ? [] : before.controls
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
    summary: readOnlyReason
      ? '截图可供阅读，' + readOnlyReason + '。请勿使用旧坐标，操作时请用 DOM 控件或重新截图。'
      : cropRef
      ? '当前控件的局部截图，可用 cdp_drag_relative 从手柄拖至目标刻度'
      : '当前视口截图，坐标单位为图像像素',
    image: 'data:image/jpeg;base64,' + btoa(parts.join('')),
    data: {
      ...(id ? { snapshot: id } : { readOnly: true }),
      screenshotMode: rawScreenshots ? 'original' : 'masked',
      imageWidth: canvas.width,
      imageHeight: canvas.height,
      cropCss: crop,
      controls,
      ...(slider ? { detectedSlider: slider } : {}),
      viewport: { width: before.width, height: before.height },
    },
  };
}
// Canvas pixels can change without a DOM mutation. Derive the actual
// starting point again, after attaching the debugger and before dispatch.
export async function refreshSlider(
  binding: Binding, args: Args, active: () => void, rawScreenshots: boolean,
) {
  const previous = snapshotFor(binding, args.snapshot);
  await makeScreenshot(binding, previous.cropRef, active, rawScreenshots);
  const latest = snapshots.get(binding.marker);
  if (!latest || latest.stamp !== previous.stamp || latest.slider?.axis !== previous.slider?.axis)
    throw new BrowserActionError('needs_observation', '控件位置或轨道已变化，请重新观察');
  return normalizeAction(binding, 'cdp_move_slider', { ...args, snapshot: latest.id });
}
