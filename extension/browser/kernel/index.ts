import type { KernelOperation, KernelReply } from '../page';
import type { Args } from '../tools';
import { pageAction } from './actions';
import { pageView } from './dom';
import { editStatus } from './edit';
import { observePage } from './observe';
import { inspectScreen } from './screen';
import { bindDocument, docAttr, fail, nodeLimit, renewHandles, stateHolder } from './state';

async function dispatch(op: KernelOperation, marker: string, args: Args, approved: string | null) {
  // The extension worker's 50 ms timer can be delayed beyond the entire
  // capture budget. Sample in the document and revalidate it after waiting.
  if (op === 'screen' && args.waitForSample === true)
    await new Promise(resolve => setTimeout(resolve, 50));
  const root = document.documentElement;
  if (!root || !['https:', 'http:'].includes(location.protocol))
    fail('permission', '只支持已授权的 HTTP/HTTPS 页面');
  if (op === 'bind') {
    if (args.expectedOrigin !== location.origin) fail('origin_changed', '绑定期间页面已跨源');
    return bindDocument(root, marker);
  }
  const state = stateHolder.__tabPilotBrowser;
  if (!state || state.marker !== marker || root.getAttribute(docAttr) !== marker)
    fail('stale_document', '目标文档已变化，请重新绑定标签页');

  const revision = [marker, state.epoch, scrollX, scrollY, innerWidth, innerHeight].join(':');
  switch (op) {
    case 'renew': return renewHandles(state);
    case 'edit_status': return editStatus(state);
    case 'type_progress': return state.edit?.progress?.() ?? null;
    case 'end_edit':
      state.edit?.close();
      return null;
    case 'read_click': {
      const receipt = state.clickProbe?.receipt ?? { delivery: 'unverified' };
      state.clickProbe?.close();
      return receipt;
    }
    case 'clear_gate': {
      const reason = state.gate?.reason;
      state.gate?.close();
      state.clickProbe?.close();
      if (reason) fail('confirmation', reason);
      return true;
    }
    case 'revoke_gate':
      if (state.gate) state.gate.reason = '该次操作已取消';
      return true;
    case 'probe_revision':
    case 'revision':
      if (op === 'probe_revision' && (document.body?.getElementsByTagName('*').length ?? 0) > nodeLimit)
        fail('needs_observation', '当前页面节点过多，无法检查全部点击事件，请使用已观察到的控件或截图');
      return revision;
    case 'observe':
      if (Array.isArray(args.listenerIndices)) {
        if (args.revision !== revision) fail('needs_observation', '检查点击事件期间页面已变化，请重新观察');
        const nodes = document.body.getElementsByTagName('*');
        state.listenerNodes = new WeakSet();
        for (const i of args.listenerIndices) {
          if (Number.isSafeInteger(i) && i >= 0 && i < nodeLimit && nodes[i]) state.listenerNodes.add(nodes[i]!);
        }
      }
      return observePage(pageView(state, true), typeof args.scanTable === 'number' ? args.scanTable : undefined);
    case 'screen':
      return inspectScreen(pageView(state), args, args.allowReadOnly === true);
    default:
      return pageAction(state, op, args, approved);
  }
}

export async function runPageOperation(
  op: KernelOperation, marker: string, args: Args, approved: string | null,
): Promise<KernelReply> {
  try {
    return { ok: true, data: await dispatch(op, marker, args, approved) };
  } catch (e) {
    return {
      ok: false,
      code: (e as Error & { code?: string }).code || 'page_error',
      message: (e as Error).message || '页面操作失败',
    };
  }
}
