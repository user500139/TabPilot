import type { Box, Screen } from '../page';
import type { Args } from '../tools';
import { trim, type PageView } from './dom';
import { readValue } from './edit';
import { fail } from './state';

function screenshotMasks(view: PageView): Box[] | string {
  const { onScreen, privateNodes, root, els, safe } = view;
  // Frame contents and embedded documents cannot be audited from the top document.
  if (
    Array.from(document.querySelectorAll<HTMLElement>('iframe,frame,object,embed,video')).some(onScreen)
  )
    return '视口内含无法核对敏感内容的嵌入区域';
  const masksFor = new Set(privateNodes.filter(onScreen));
  // A site can mirror a field or credential outside the input. Mask the text container as well.
  const walker = document.createTreeWalker(document.body || root, NodeFilter.SHOW_TEXT);
  let scanned = 0;
  while (walker.nextNode()) {
    if (++scanned > 50000) return '页面过大，无法完整检查截图中的敏感内容';
    const p = walker.currentNode.parentElement,
      text = walker.currentNode.textContent || '';
    if (p && !p.closest('script,style,noscript,template') && safe(text) !== text && onScreen(p))
      masksFor.add(p);
  }
  for (const e of els) {
    const value = readValue(e);
    if (value && safe(value) !== value && onScreen(e)) masksFor.add(e);
  }
  return [...masksFor].map((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - 6, y: r.top - 6, w: r.width + 12, h: r.height + 12 };
  });
}

export function inspectScreen(view: PageView, args: Args, allowReadOnly = false): Screen {
  const { state, width, height, inViewport, centerReceivesPointer, sig, isPrivate, fieldLabel, safe } = view;
  // Only the adapter's read operation can allow an unauditable viewport.
  // Coordinate preflight and masked screenshots still require a full scan.
  const audit = screenshotMasks(view);
  const readOnlyReason = typeof audit === 'string' ? audit : undefined;
  if (readOnlyReason && !allowReadOnly)
    fail('privacy', readOnlyReason + '，已暂停遮罩截图和坐标操作');
  const masks = typeof audit === 'string' ? [] : audit;
  function bounds(el: HTMLElement) {
    const r = el.getBoundingClientRect(),
      x = Math.max(0, r.x),
      y = Math.max(0, r.y);
    return { x, y, w: Math.min(width, r.right) - x, h: Math.min(height, r.bottom) - y };
  }
  let crop = { x: 0, y: 0, w: width, h: height };
  if (args.cropRef) {
    const entry = state.refs.get(String(args.cropRef));
    if (
      !entry ||
      !entry.node.isConnected ||
      sig(entry.node) !== entry.signature ||
      !inViewport(entry.node) ||
      isPrivate(entry.node)
    )
      fail('needs_observation', '控件引用已失效，请重新观察');
    crop = bounds(entry.node);
  }
  const visibleRefs = [...state.refs.values()].filter(e => inViewport(e.node) && !isPrivate(e.node));
  const controls = visibleRefs
    .filter(e => e.node.matches('canvas,[role="slider"],input[type="range"]'))
    .map((e) => ({ ref: e.ref, label: trim(safe(fieldLabel(e.node)), 160), rect: bounds(e.node) }));
  const viewport = window.visualViewport;
  if (viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop))
    fail('needs_observation', '请结束触控放大后再截图');
  // CSS layout can change without any DOM mutation. Recheck all observed targets,
  // including occlusion, both around capture and when validating the snapshot for input.
  const geometry = JSON.stringify([
    width, height, scrollX, scrollY, devicePixelRatio, viewport?.width, viewport?.height,
    visibleRefs.map(e => [e.ref, bounds(e.node), centerReceivesPointer(e.node)]),
  ]);
  return {
    width,
    height,
    readOnlyReason,
    masks,
    crop,
    controls,
    geometry,
    stamp: JSON.stringify([state.screenEpoch, masks, geometry]),
  };
}
