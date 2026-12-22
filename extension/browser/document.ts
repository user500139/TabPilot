import { pageKernel, type KernelOperation, type KernelReply, type PageObservation } from './page';
import type { Args } from './tools';

export interface Binding {
  tabId: number;
  documentId: string;
  marker: string;
  origin: string;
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

async function run<T>(
  tabId: number,
  documentId: string | null,
  origin: string | null,
  op: KernelOperation,
  marker: string,
  args: Args = {},
  approved: string | null = null,
) {
  let rows: chrome.scripting.InjectionResult<KernelReply>[];
  try {
    // Select the live main frame every time. An old document ID may still exist in the back/forward cache.
    const target = { tabId, frameIds: [0] };
    if (op === 'bind') {
      // Only install code here. Origin and document checks run inside the isolated
      // bundle before it can create state, read the DOM or perform any action.
      await chrome.scripting.executeScript({ target, world: 'ISOLATED', files: ['page-kernel.js'] });
    }
    rows = await chrome.scripting.executeScript({
      target,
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

export async function page<T>(binding: Binding, op: KernelOperation, args: Args = {}, approved: string | null = null) {
  return (await run<T>(binding.tabId, binding.documentId, binding.origin, op, binding.marker, args, approved))
    .data;
}
export function observe(binding: Binding, scanTable?: number): Promise<PageObservation> {
  return page(binding, 'observe', scanTable ? { scanTable } : {});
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
