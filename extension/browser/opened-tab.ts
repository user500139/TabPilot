// Listen only while a navigation-capable action is in flight. A user's tab switch is
// not a navigation target. Chrome also supplies the source for links with noopener.
export function watchOpenedTab(sourceTabId: number, origin: string, signal: AbortSignal) {
  const targets = new Set<number>();
  let notify: (() => void) | undefined;
  const onCreated = (event: chrome.webNavigation.WebNavigationSourceCallbackDetails) => {
    if (event.sourceTabId !== sourceTabId || event.sourceFrameId !== 0) return;
    targets.add(event.tabId);
    notify?.();
  };
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onCreated);
  const close = () => {
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onCreated);
    signal.removeEventListener('abort', close);
    notify?.();
  };
  signal.addEventListener('abort', close, { once: true });
  return {
    close,
    async take(graceMs = 0) {
      signal.throwIfAborted();
      if (!targets.size && graceMs) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          notify = () => { clearTimeout(timer); resolve(); };
        });
        notify = undefined;
      }
      if (!targets.size) return undefined;
      const deadline = Date.now() + 4000;
      for (;;) {
        signal.throwIfAborted();
        if (targets.size !== 1) throw new Error('操作打开了多个标签页，请在目标页继续。');
        const [id] = targets;
        const tab = await chrome.tabs.get(id!);
        // pendingUrl may still redirect. Bind only after a real document has committed.
        if (tab.url && tab.url !== 'about:blank' && !tab.pendingUrl) {
          if (new URL(tab.url).origin !== origin) throw new Error('新标签页已跨站，请在目标页重新发送任务。');
          close();
          targets.clear();
          return id;
        }
        if (Date.now() >= deadline) throw new Error('新标签页尚未完成导航，请在目标页继续。');
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    },
  };
}
