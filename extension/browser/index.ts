import { moveHistory } from './navigation';
import { waitForPage } from './write-observation';
import { unknownResult, type BrowserResult } from './action';
import {
  command, detachDebugger, hasPlaywright, releasePlaywright, withDebugger, type HostRpc,
} from './connections';
import { BrowserActionError, observe, page, type Binding } from './document';
import { fillEditor, navigate } from './dom';
import { executeInput, executePlaywright } from './input';
import { activateNative } from './native-action';
import type { ClickTarget, PageObservation } from './page';
import { makeScreenshot, normalizeAction, refreshSlider, revokeSnapshot } from './screenshots';
import { checkArgs, type Args, type FillField } from './tools';

export type { BrowserResult } from './action';
export { bridgeFor, connectPlaywright, playwrightReady, releasePlaywright, type HostRpc } from './connections';
export { BrowserActionError, bindTab, observe, pageRevision, type Binding } from './document';
export { browserTools } from './tools';
export { isActivationTool, isBrowserTool, isWriteTool } from './effects';
export type { PageObservation, Control, ClickTarget, ClickReceipt, ScrollReceipt } from './page';

export function renewBinding(binding: Binding): Promise<boolean> {
  revokeSnapshot(binding);
  return page(binding, 'renew');
}

export async function releaseBrowser(binding: Binding, hostRpc: HostRpc, keepPlaywright = false) {
  revokeSnapshot(binding);
  await detachDebugger(binding);
  if (hasPlaywright(binding)) {
    await page(binding, 'revoke_gate').catch(() => {});
    if (!keepPlaywright) await releasePlaywright(binding, hostRpc);
  }
}

export async function prepareAction(
  binding: Binding,
  name: string,
  args: Args,
): Promise<{
  confirmation: string | null;
  submissionKeyMaterial?: string;
  clickTarget?: ClickTarget;
}> {
  checkArgs(name, args);
  return page(binding, 'prepare', normalizeAction(binding, name, args));
}

// Resolve listener nodes in the top document without evaluating page scripts.
// Only indices cross into the isolated kernel, which checks the revision before
// applying the same visibility, identity and privacy rules as a normal observation.
async function findClickables(binding: Binding, active: () => void): Promise<BrowserResult> {
  const send = <T>(method: string, params: object) => {
    active();
    return command<T>(binding.tabId, method, params);
  };
  active();
  const revision = await page<string>(binding, 'probe_revision');
  const { root } = await send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
  const { object } = await send<{ object: { objectId: string } }>('DOM.resolveNode', { nodeId: root.nodeId });
  const { listeners } = await send<{ listeners: { type: string; backendNodeId?: number }[] }>(
    'DOMDebugger.getEventListeners', { objectId: object.objectId, depth: -1, pierce: false },
  );
  const ids = new Set<number>();
  for (const event of listeners)
    if (event.type === 'click' && event.backendNodeId) ids.add(event.backendNodeId);
  const listenerIndices: number[] = [];
  if (ids.size) {
    const { nodeIds } = await send<{ nodeIds: number[] }>('DOM.querySelectorAll', {
      nodeId: root.nodeId, selector: 'body *',
    });
    const mapped = await send<{ nodeIds: number[] }>('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [...ids].slice(0, 300),
    });
    const clickable = new Set(mapped.nodeIds.filter(Boolean));
    nodeIds.slice(0, 6000).forEach((id, i) => { if (clickable.has(id)) listenerIndices.push(i); });
  }
  active();
  return {
    summary: '已检查点击事件并重新观察页面',
    data: await page<PageObservation>(binding, 'observe', { listenerIndices, revision }),
  };
}

// Keep the loop in the worker so a stop or new user instruction can interrupt
// the batch between fields. Only one tool receipt goes back to the model.
async function fillBatch(binding: Binding, action: Args, active: () => void): Promise<BrowserResult> {
  const fields: { ref: string; verified: true; dispatched: boolean }[] = [];
  const requested = action.fields as FillField[];
  try {
    for (const field of requested) {
      active();
      const result = await page<{ verified: true; dispatched: boolean }>(
        binding, 'execute', { action: 'dom_fill_batch', field },
      );
      fields.push({ ref: field.ref, ...result });
    }
    // A later change handler may have reset an earlier field.
    await page(binding, 'check', { ...action, verify: true });
  } catch (error) {
    const dispatched = fields.filter(f => f.dispatched).length;
    if (!dispatched && error instanceof BrowserActionError &&
        ['cancelled', 'edit_blocked', 'needs_observation', 'invalid'].includes(error.code)) throw error;
    const stage = fields.length < requested.length
      ? `第 ${fields.length + 1} 项中止，后续项未执行` : '整批最终核验失败';
    const detail = error instanceof BrowserActionError ? error.message : '无法核对页面';
    throw new BrowserActionError('edit_unverified',
      `${stage}。此前逐项核验 ${fields.length}/${requested.length} 项，其中写入 ${dispatched} 项。请核对现状，勿整批重试。\n${detail}`);
  }
  return { summary: `已核实 ${fields.length} 项，未点击提交。`,
    data: { verified: true, dispatched: fields.some(f => f.dispatched), fields } };
}

export async function executeAction(
  binding: Binding,
  name: string,
  args: Args,
  hostRpc: HostRpc,
  approval?: string | null,
  signal?: AbortSignal,
  expectedRef?: string,
  rawScreenshots = false,
  attachments?: import('./upload').Attachment[],
): Promise<BrowserResult> {
  const active = () => {
    if (signal?.aborted) throw new BrowserActionError('cancelled', '任务已停止');
  };
  active();
  checkArgs(name, args);
  const action = normalizeAction(binding, name, args);
  const confirmed = approval ?? null;

  if (name === 'dom_scan') throw new Error('列表扫描需要经过会话级逐步校验');
  if (name === 'pw_read' || name === 'pw_wait' || name === 'pw_click')
    return executePlaywright(binding, name, action, hostRpc, confirmed, active);

  if (name.startsWith('dom_')) await detachDebugger(binding);
  active();
  const checked = await page<{ richText?: boolean; needsFocus?: boolean }>(binding, 'check', action, confirmed);
  active();
  switch (name) {
    case 'dom_observe':
      return { summary: '已观察当前文档', data: await observe(binding) };
    case 'dom_history': return moveHistory(binding, String(action.direction), hostRpc, active);
    case 'dom_navigate':
      return navigate(binding, String(action.url), active);
    case 'dom_read':
    case 'dom_find':
      return { summary: name === 'dom_read' ? '已按范围读取' : '已搜索当前文档', data: await page(binding, 'execute', action, confirmed) };
    case 'dom_wait':
      return waitForPage(action, () => observe(binding), active);
    case 'dom_fill_batch':
      return fillBatch(binding, action, active);
    case 'dom_upload': {
      if (!confirmed || !attachments) throw new BrowserActionError('permission', '缺少本次确认时选择的文件');
      const data = await page(binding, 'execute', { ...action, attachments }, confirmed);
      return { summary: '已把所选文件交给网页，请核对上传结果', data };
    }
    case 'dom_select_options':
    case 'dom_reveal':
    case 'dom_fill':
    case 'dom_selection':
    case 'dom_select':
    case 'dom_scroll':
    case 'dom_click':
      if (name === 'dom_fill' && checked.richText)
        return fillEditor(binding, action, hostRpc, active, !!checked.needsFocus);
      try {
        const data = await page(binding, 'execute', action, confirmed);
        return { summary: '已执行网页操作，请核对页面结果', data };
      } catch (error) {
        if (error instanceof BrowserActionError &&
            ['permission', 'origin_changed', 'stale_document', 'page_error'].includes(error.code))
          throw unknownResult();
        throw error;
      }
    case 'cdp_dialog':
    case 'cdp_download':
      return withDebugger(binding, hostRpc, false, () => activateNative(binding, action, confirmed, active));
    case 'cdp_find_clickables':
      if (hasPlaywright(binding))
        throw new BrowserActionError('needs_observation', '当前已连接 Playwright，请使用已有控件');
      return withDebugger(binding, hostRpc, false, () => findClickables(binding, active));
    case 'cdp_crop':
    case 'cdp_segment':
    case 'cdp_inspect_control':
    case 'cdp_screenshot': {
      const crop = name === 'cdp_inspect_control' ? String(action.ref) : undefined;
      return withDebugger(binding, hostRpc, true, async () => {
        active();
        if (name === 'cdp_segment') {
          revokeSnapshot(binding);
          await page(binding, 'execute', action, confirmed);
          // The stamp includes visible control handles. Establish the new
          // viewport's handles before capture, just as a subsequent read will.
          active();
          await observe(binding);
        }
        return makeScreenshot(binding, crop, active, rawScreenshots, action);
      }, true);
    }
    case 'cdp_move_slider':
    case 'cdp_drag':
    case 'cdp_drag_relative':
    case 'cdp_click':
    case 'cdp_double_click':
    case 'cdp_right_click':
    case 'cdp_hover':
    case 'cdp_wheel':
    case 'cdp_shortcut':
    case 'cdp_type':
    case 'cdp_key':
      return withDebugger(binding, hostRpc, false, async () => {
        active();
        if (name !== 'cdp_move_slider') return executeInput(binding, action, confirmed, active, expectedRef);
        await page(binding, 'check', action, confirmed);
        const fresh = await refreshSlider(binding, args, active, rawScreenshots);
        return executeInput(binding, fresh, confirmed, active);
      });
  }
}
