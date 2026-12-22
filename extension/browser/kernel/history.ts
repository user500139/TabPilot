import type { PageObservation } from '../page';
import { fail } from './state';

// The Navigation API exposes traversal within the current same-origin
// history segment. No history URLs, titles, entry keys or counts leave the
// document. When unavailable, the final entry-ID check remains authoritative.
export function historyDirections(): PageObservation['history'] {
  const nav = (globalThis as { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
  if (typeof nav?.canGoBack !== 'boolean' || typeof nav.canGoForward !== 'boolean') return;
  return { back: nav.canGoBack, forward: nav.canGoForward };
}

export function checkHistory(direction: unknown) {
  if ((direction === 'back' || direction === 'forward') && historyDirections()?.[direction] === false)
    fail('history_unavailable', '当前没有可用的同源历史记录，未执行导航。');
  return { confirmation: null };
}
