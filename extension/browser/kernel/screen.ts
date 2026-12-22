import type { Box, Screen } from '../page';
import type { Args } from '../tools';
import { trim, type PageView } from './dom';
import { readValue } from './edit';
import { fail } from './state';
import { canMapFrame, composedParent, frameDocument } from './tree';
import { maxScroll } from './viewport';

function screenshotMasks(view: PageView): Box[] | string {
  const { onScreen, privateNodes, els, safe, roots, queryAll, bounds } = view;
  const masksFor = new Set(privateNodes.filter(onScreen));
  // Uninspectable embedded documents are opaque, not a reason to disable the
  // unrelated controls around them. Hit testing independently rejects them.
  for (const el of queryAll<HTMLElement>('iframe,frame,object,embed,video')) {
    if (!onScreen(el)) continue;
    const child = frameDocument(el);
    if (!child || !roots.includes(child) || !canMapFrame(el)) masksFor.add(el);
  }
  // A site can mirror a field or credential outside the input. Mask the text container as well.
  let scanned = 0;
  for (const scope of roots) {
    const walker = document.createTreeWalker((scope as Document).body || scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (++scanned > 50000) return '页面过大，无法完整检查截图中的敏感内容';
      const p = composedParent(walker.currentNode);
      const text = walker.currentNode.textContent || '';
      if (p && !p.closest('script,style,noscript,template') && safe(text) !== text && onScreen(p))
        masksFor.add(p);
    }
  }
  for (const e of els) {
    const value = readValue(e);
    if (value && safe(value) !== value && onScreen(e)) masksFor.add(e);
  }
  return [...masksFor].map((el) => {
    const r = bounds(el);
    return { x: r.left - 6, y: r.top - 6, w: r.width + 12, h: r.height + 12 };
  });
}

export function inspectScreen(view: PageView, args: Args, allowReadOnly = false): Screen {
  const { state, width, height, inViewport, centerReceivesPointer, sig, fieldLabel, safe, visibleBox } = view;
  const audit = screenshotMasks(view);
  const readOnlyReason = typeof audit === 'string' ? audit : undefined;
  if (readOnlyReason && !allowReadOnly)
    fail('privacy', readOnlyReason + '，已暂停遮罩截图和坐标操作');
  const masks = typeof audit === 'string' ? [] : audit;
  let crop = { x: 0, y: 0, w: width, h: height };
  let segment: Screen['segment'];
  if (args.cropRef) {
    const entry = state.refs.get(String(args.cropRef));
    if (
      !entry ||
      !entry.node.isConnected ||
      sig(entry.node) !== entry.signature ||
      !inViewport(entry.node)
    )
      fail('needs_observation', '控件引用已失效，请重新观察');
    crop = visibleBox(entry.node)!;
  } else if (args.rectangle) {
    const { x, y, w, h } = args.rectangle as Box;
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < 1 || h < 1 ||
        x + w > width || y + h > height)
      fail('needs_observation', '截图范围超出当前视口，请核对视口大小');
    crop = { x, y, w, h };
  } else if (args.segmentTarget) {
    const target = String(args.segmentTarget);
    const area = target === 'document' ? view.doc : state.areas.get(target);
    if (!area?.isConnected) fail('needs_observation', '截图区域已失效，请重新观察');
    let clipped = false;
    if (target !== 'document') {
      const box = view.scrollBox(area as HTMLElement);
      if (!box?.y) fail('needs_observation', '截图区域已被遮挡或不再可滚动');
      crop = box.rect;
      const rect = view.bounds(area);
      clipped = crop.y > rect.y + 0.5 || crop.h < rect.height - 0.5;
    }
    const top = target === 'document' ? scrollY : area.scrollTop;
    const max = maxScroll(area), atBottom = top >= max - 0.5;
    const span = Math.max(1, Math.floor(Math.min(area.clientHeight, crop.h)));
    const overlap = Math.min(span - 1, Math.floor(Number(args.overlap)));
    const nextTop = atBottom ? null : Math.min(max, top + span - overlap);
    segment = { target, top, max, atBottom, height: span, overlap, nextTop, clipped };
  }
  const visibleRefs = [...state.refs.values()].filter(e => inViewport(e.node));
  const controls = visibleRefs
    .filter(e => e.node.matches('canvas,[role="slider"],input[type="range"]'))
    .map((e) => ({ ref: e.ref, label: trim(safe(fieldLabel(e.node)), 160), rect: visibleBox(e.node)! }));
  const viewport = window.visualViewport;
  if (viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop))
    fail('needs_observation', '请结束触控放大后再截图');
  // CSS layout can change without any DOM mutation. Recheck all observed targets,
  // including occlusion, both around capture and when validating the snapshot for input.
  const geometry = JSON.stringify([
    width, height, scrollX, scrollY, devicePixelRatio, viewport?.width, viewport?.height,
    visibleRefs.map(e => [e.ref, visibleBox(e.node), centerReceivesPointer(e.node)]),
    view.queryAll<HTMLElement>('iframe,frame,object,embed,video').filter(view.onScreen).map(e => {
      const child = frameDocument(e)?.defaultView;
      return [view.bounds(e), child?.scrollX, child?.scrollY];
    }),
  ]);
  return {
    width,
    height,
    readOnlyReason,
    masks,
    crop,
    segment,
    controls,
    geometry,
    stamp: JSON.stringify([state.screenEpoch, masks, geometry]),
  };
}
