import { unknownResult, type BrowserResult } from './action';
import { command, debuggerInUse, hasPlaywright, withDebugger, type HostRpc } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import type { EditPlan, EditStatus } from './page';
import { revokeSnapshot } from './screenshots';
import type { Args } from './tools';

export async function navigate(binding: Binding, url: string, active: () => void): Promise<BrowserResult> {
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

// These fixed descriptions are saved in action history. Never include an
// InputEvent, a selection, the requested text or the editor HTML here.
const editFailure: Record<Exclude<EditStatus, 'matched'>, string> = {
  guard_focus: '焦点或输入目标已改变，Tab Pilot 已拦截输入',
  guard_selection: '正文选区已改变，Tab Pilot 已拦截输入',
  guard_missing: '无法确定唯一的正文选区，Tab Pilot 已拦截输入',
  guard_outside: '选区已离开空白正文，Tab Pilot 已拦截输入',
  guard_native: '无法确认浏览器的写入位置仍在空白正文选区内，Tab Pilot 已拦截输入',
  guard_content: '编辑器内容或保护区域已改变，Tab Pilot 已拦截输入',
  page_cancelled: '网页取消了默认输入，正文未改变',
  restored: '正文曾发生变化，随后恢复了原内容',
  input_unchanged: '已检测到输入事件，但正文未改变',
  no_input: '检测到输入请求，未检测到后续输入事件，正文未改变',
  no_events: '未检测到编辑器输入事件，正文未改变',
  format: '正文的换行或空格与请求不符',
  lost: '编辑器、签名或引用已变化，无法核实输入',
  different: '正文与请求不符或仍在变化',
};

export async function fillEditor(binding: Binding, args: Args, rpc: HostRpc, active: () => void, needsFocus: boolean): Promise<BrowserResult> {
  const edit = async (localEdit: boolean) => {
    active();
    try {
      const plan = await page<EditPlan>(binding, 'begin_edit', { ...args, localEdit });
      if (!localEdit && !plan.skip && plan.text) {
        active();
        await command(binding.tabId, 'Input.insertText', { text: plan.text });
      }
      active();
      const status = await page<EditStatus>(binding, 'edit_status');
      active();
      if (status === 'matched') {
        revokeSnapshot(binding);
        return {
          summary: plan.skip ? '正文已符合要求，未重复填写' : '已填写并核对富文本正文',
          data: { dispatched: !plan.skip, verified: true, mode: args.mode },
        };
      }
      const method = plan.skip ? '核对时' : localEdit ? '本地编辑时' : '浏览器输入时';
      throw new BrowserActionError('edit_unverified', method + editFailure[status] + '，请核对页面');
    } catch (error) {
      if (error instanceof BrowserActionError &&
          ['edit_blocked', 'edit_unverified', 'cancelled', 'needs_observation', 'privacy'].includes(error.code)) throw error;
      throw new BrowserActionError('edit_unverified', '未能核对输入后的正文，请检查页面');
    } finally {
      await page(binding, 'end_edit').catch(() => {});
    }
  };
  // withDebugger releases the Playwright bridge. Use the same selection &
  // verification locally when connected, or when CDP cannot attach before dispatch.
  if (debuggerInUse(binding))
    throw new BrowserActionError('edit_blocked', '另一个任务正在使用此标签页，未填写');
  if (hasPlaywright(binding) || !args.value) return edit(true);
  try {
    return await withDebugger(binding, rpc, false, async () => {
      if (!needsFocus) return edit(false);
      // Input.insertText focuses the page before committing. Let focus handlers
      // run before begin_edit revalidates the host and places the caret.
      active();
      const focus = (enabled: boolean) =>
        command(binding.tabId, 'Emulation.setFocusEmulationEnabled', { enabled });
      const enabled = await focus(true).then(() => true, () => false);
      try {
        return await edit(false);
      } finally {
        if (enabled) await focus(false).catch(() => {});
      }
    });
  } catch (error) {
    if (error instanceof BrowserActionError && error.code === 'unavailable') return edit(true);
    throw error;
  }
}
