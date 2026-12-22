import { unknownResult } from './action';
import { command, type HostRpc, withDebugger } from './connections';
import { BrowserActionError, page, type Binding } from './document';

type History = { currentIndex: number; entries: { id: number; url: string }[] };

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
    await withDebugger(binding, rpc, false, async () => {
      const history = await command<History>(tabId, 'Page.getNavigationHistory');
      const target = history.entries[history.currentIndex + (direction === 'back' ? -1 : 1)];
      if (!target) throw new BrowserActionError('needs_observation', '已到浏览历史边界');
      const url = new URL(target.url);
      if (url.origin !== origin || !/^https?:$/.test(url.protocol) || url.username || url.password)
        throw new BrowserActionError('permission', '目标历史记录不在当前授权站点内');
      await page(binding, 'revision');
      active();
      await command(tabId, 'Page.navigateToHistoryEntry', { entryId: target.id });
      for (let i = 0; i < 60; i++) {
        active();
        const current = await command<History>(tabId, 'Page.getNavigationHistory');
        if (current.entries[current.currentIndex]?.id === target.id) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw unknownResult();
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
