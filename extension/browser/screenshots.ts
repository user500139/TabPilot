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

export function hasSnapshot(binding: Binding, requireSlider: boolean) {
  const latest = snapshots.get(binding.marker);
  return !!latest && (!requireSlider || !!latest.slider);
}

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
  if (name === 'cdp_wheel') Object.assign(coords, { deltaX: args.deltaX, deltaY: args.deltaY });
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

async function captureFrame(binding: Binding, before: Screen, detailed: boolean) {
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
  const crop = before.crop;
  return command<{ data: string }>(binding.tabId, 'Page.captureScreenshot', {
    format: 'jpeg',
    quality: detailed ? 96 : 82,
    captureBeyondViewport: true,
    clip: {
      x: dip.pageX + crop.x * zoom,
      y: dip.pageY + crop.y * zoom,
      width: crop.w * zoom,
      height: crop.h * zoom,
      scale: detailed ? Math.min(2, 2400 / Math.max(crop.w * zoom, crop.h * zoom)) : 1,
    },
  });
}

function screenChange(a: Screen, b: Screen) {
  if (a.width !== b.width || a.height !== b.height) return '浏览器视口尺寸变化';
  if (JSON.stringify(a.masks) !== JSON.stringify(b.masks)) return '敏感内容遮罩变化';
  if (a.geometry !== b.geometry || JSON.stringify(a.crop) !== JSON.stringify(b.crop) ||
      JSON.stringify(a.segment) !== JSON.stringify(b.segment))
    return '滚动位置、缩放或控件布局变化';
  if (a.stamp !== b.stamp) return '页面内容或属性变化';
}

async function captureScreen(
  binding: Binding, cropRef: string | undefined, active: () => void, rawScreenshots: boolean,
  action: Args,
) {
  const detailed = action.action === 'cdp_crop';
  const target = {
    cropRef, allowReadOnly: rawScreenshots,
    ...(detailed && { rectangle: { x: action.x, y: action.y, w: action.width, h: action.height } }),
    ...(action.action === 'cdp_segment' && { segmentTarget: action.target, overlap: action.overlap }),
  };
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
    // Attaching the debugger can reflow form widgets shortly after the first
    // sample. Give it one fresh pair of stable frames, even in original mode.
    if (priorChange && (!rawScreenshots || checks === 0)) {
      reason = priorChange;
      previous = before;
      continue;
    }
    captures++;
    const raw = await captureFrame(binding, before, detailed);
    active();
    const after = await page<Screen>(binding, 'screen', target);
    reason = screenChange(before, after);
    if (rawScreenshots && reason && captures === 1 &&
        before.geometry !== after.geometry && performance.now() + 70 < deadline) {
      previous = after;
      continue;
    }
    // The capture must still depict the requested viewport or control. A
    // navigation or document replacement fails the page() checks on both sides.
    if (!reason || (rawScreenshots && before.width === after.width && before.height === after.height &&
        JSON.stringify(before.crop) === JSON.stringify(after.crop) &&
        JSON.stringify(before.segment) === JSON.stringify(after.segment))) {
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
  action: Args = {},
): Promise<BrowserResult> {
  active();
  revokeSnapshot(binding);
  const { before, raw, readOnlyReason } = await captureScreen(binding, cropRef, active, rawScreenshots, action);
  const bytes = Uint8Array.from(atob(raw.data), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const crop = before.crop, detailed = action.action === 'cdp_crop';
  const w = bitmap.width,
    h = bitmap.height,
    scale = Math.min(1, (detailed ? 2400 : 1600) / Math.max(w, h));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new BrowserActionError('privacy', '无法处理截图');
  }
  try {
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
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
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: detailed ? 0.94 : 0.78 });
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
    .filter(({ ref, rect }) => (!cropRef || ref === cropRef) && rect.x < crop.x + crop.w &&
      rect.y < crop.y + crop.h && rect.x + rect.w > crop.x && rect.y + rect.h > crop.y)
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
      : before.segment
      ? '分段截图，实际纵向位置 ' + before.segment.top +
        (before.segment.atBottom ? '，已到滚动边界' : '，下次从 ' + before.segment.nextTop + ' 继续') +
        (before.segment.clipped ? '。区域有部分被裁切，请调整外层滚动位置核对遗漏' : '')
      : detailed
      ? '高清区域截图，坐标从局部图像左上角起算'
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
      ...(before.segment && { segment: before.segment }),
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
