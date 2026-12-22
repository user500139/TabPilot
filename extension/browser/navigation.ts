import { unknownResult } from './action';
import { command, type HostRpc, withDebugger } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import { commitsAt } from './kernel/intent';
import { field, hidden, privateQueryKey, publicRoute, standalone } from '../../host/src/shared/mask';

type History = { currentIndex: number; entries: { id: number; url: string }[] };

function sameSite(url: URL, origin: string) {
  return url.origin === origin && /^https?:$/.test(url.protocol) && !url.username && !url.password && !commitsAt(url);
}

// Input is an emitted page.url, never a browser history entry or a URL
// extracted from generated text. Do not rewrite a private URL to make it fit.
export function safeReturnUrl(raw: string, origin: string) {
  if (!raw || raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    if (url.href !== raw || !sameSite(url, origin) || (url.hash && !publicRoute(url.hash))) return false;
    for (const key of url.searchParams.keys()) if (privateQueryKey.test(key)) return false;
    const decoded = decodeURIComponent(raw);
    return !decoded.includes(hidden) && !field.test(decoded) && decoded.search(standalone) < 0;
  } catch {
    return false;
  }
}

// Never give the model the browser history. Check the exact destination locally
// and navigate by immutable entry ID, including same-document history entries.
export async function moveHistory(binding: Binding, direction: string, rpc: HostRpc, active: () => void) {
  const { tabId, origin } = binding;
  if (!['back','forward','reload'].includes(direction))
    throw new BrowserActionError('needs_observation', '当前任务没有可返回的来源标签页');
  if (direction === 'reload') {
    active();
    await chrome.tabs.reload(tabId);
  } else {
    let dispatched = false;
    await withDebugger(binding, rpc, false, async () => {
      const history = await command<History>(tabId, 'Page.getNavigationHistory');
      const target = history.entries[history.currentIndex + (direction === 'back' ? -1 : 1)];
      const url = target && URL.parse(target.url);
      if (!target || !url || !sameSite(url, origin))
        throw new BrowserActionError('history_unavailable', '当前没有可用的同源历史记录，未执行导航。');
      await page(binding, 'revision');
      active();
      dispatched = true;
      await command(tabId, 'Page.navigateToHistoryEntry', { entryId: target.id });
      for (let i = 0; i < 60; i++) {
        active();
        const current = await command<History>(tabId, 'Page.getNavigationHistory');
        if (current.entries[current.currentIndex]?.id === target.id) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw unknownResult();
    }, true).catch(error => {
      if (!dispatched && error instanceof BrowserActionError &&
          (error.code === 'unavailable' || error.code === 'needs_observation'))
        throw new BrowserActionError('history_unavailable', '无法核实同源历史记录，未执行导航。');
      throw error;
    });
  }
  const deadline = Date.now() + 12000;
  do {
    active();
    const tab = await chrome.tabs.get(tabId);
    if (tab.url && new URL(tab.url).origin !== origin) throw new BrowserActionError('origin_changed', '已离开授权站点');
    if (!tab.pendingUrl && tab.status === 'complete') {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (frame && (direction !== 'reload' || frame.documentId !== binding.documentId))
        return { summary: '已完成浏览器导航，请核对页面状态', data: { direction, dispatched: true } };
    }
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (Date.now() < deadline);
  throw unknownResult();
}
