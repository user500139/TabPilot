import { unknownResult, type BrowserResult } from './action';
import { command } from './connections';
import { BrowserActionError, page, type Binding } from './document';
import { revokeSnapshot } from './screenshots';
import type { Args } from './tools';

type FrameTree = {
  frame: { id: string; securityOrigin?: string; url: string };
  childFrames?: FrameTree[];
};

// A browser dialog pauses the page script that opened it. Start the listener
// before dispatch and service the dialog while that call is still outstanding.
export async function activateNative(
  binding: Binding, args: Args, approval: string | null, active: () => void,
): Promise<BrowserResult> {
  if (!approval) throw new BrowserActionError('confirmation', '需确认本次弹窗或下载操作');
  active();
  const { tabId, origin } = binding;
  await command(tabId, 'Page.enable');
  const { framePath, link } = await page<{ framePath: number[]; link?: string }>(binding, 'check', args, approval);
  const { frameTree } = await command<{ frameTree: FrameTree }>(tabId, 'Page.getFrameTree');
  let target: FrameTree | undefined = frameTree;
  for (const index of framePath) target = target?.childFrames?.[index];
  if (!target || (target.frame.securityOrigin || URL.parse(target.frame.url)?.origin) !== origin)
    throw new BrowserActionError('needs_observation', '无法核对弹窗或下载所在的页面');
  const frameId = target.frame.id;
  const dialog = args.action === 'cdp_dialog';
  let deadline = Date.now() + 5000;
  let dispatched = false, failure: unknown;
  let invalidated = false, opened = false, matched = false, handled = false;
  let guid: string | undefined, outcome: BrowserResult | undefined;
  const result = (summary: string, status: string, verified = false): BrowserResult =>
    ({ summary, data: { dispatched: true, status, verified } });

  // Never return a native prompt's default text, message, response, file path,
  // download URL or filename. Only the browser's typed receipts cross this boundary.
  function onEvent(source: chrome.debugger.DebuggerSession, method: string, params: Record<string, unknown> = {}) {
    if (source.tabId !== tabId || source.sessionId) return;
    if (method === 'Page.frameNavigated' && (params.frame as { id?: string })?.id === frameId ||
        method === 'Page.frameDetached' && params.frameId === frameId)
      invalidated = true;
    if (method === 'Page.javascriptDialogOpening' && params.frameId === frameId && !invalidated) {
      // Once a download has started, unrelated prompts are outside this
      // action. Never handle a navigation dialog or interact with another frame.
      if (params.type === 'beforeunload' || guid || (!dialog && dispatched)) return;
      try { active(); } catch { return; }
      matched = dialog && !opened && params.type === args.kind && params.message === args.expected;
      opened = true;
      const accept = matched && args.accept === true;
      // Fail closed on a mismatch or a second prompt, including an unexpected
      // confirmation in a download flow. Never supply text to an unknown prompt.
      void command(tabId, 'Page.handleJavaScriptDialog', {
        accept, ...(accept && args.kind === 'prompt' && { promptText: args.response }),
      }).then(() => { handled = true; }, () => {
        outcome = result('未能核对弹窗的关闭结果，请检查网页', 'unverified');
      });
    }
    if (opened && method === 'Page.javascriptDialogClosed' && params.frameId === frameId) {
      if (!matched) outcome = result('原生弹窗与确认内容不符，未执行预期操作', 'mismatch');
      else if (params.result === args.accept &&
          (args.kind !== 'prompt' || !args.accept || params.userInput === args.response))
        outcome = result('已核实原生弹窗处理结果，请另行核对网页业务状态', args.accept ? 'accepted' : 'dismissed', true);
      else outcome = result('原生弹窗已关闭，实际处理结果与预期不同', 'unverified');
    }
    if (dialog || opened) return;
    if (method === 'Page.downloadWillBegin' && params.frameId === frameId && !invalidated &&
        typeof params.guid === 'string' && (!link || String(params.url).split('#')[0] === link)) {
      if (guid && guid !== params.guid) {
        outcome = result('出现多个下载，无法唯一核对本次文件', 'ambiguous');
        return;
      }
      guid = params.guid;
      deadline = Date.now() + 20000;
    }
    if (method === 'Page.downloadProgress' && guid && params.guid === guid && !outcome) {
      if (params.state === 'completed') outcome = result('浏览器已报告下载完成', 'completed', true);
      if (params.state === 'canceled') outcome = result('浏览器报告下载取消或中断', 'canceled');
    }
  }

  active();
  revokeSnapshot(binding);
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    void page(binding, 'execute', args, approval).then(() => { dispatched = true; }, error => { failure = error; });
    while (Date.now() < deadline) {
      active();
      if (failure && !opened && !guid) {
        if (failure instanceof BrowserActionError && ['needs_observation', 'confirmation'].includes(failure.code))
          throw failure;
        throw unknownResult();
      }
      if (outcome && (dispatched || failure) && (!opened || handled)) return outcome;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!dispatched || (opened && !handled)) throw unknownResult();
    if (guid) return result('下载已开始，等待到期仍未核实完成状态，请勿重复下载', 'started');
    return result('已点击，等待到期未核实预期的' + (dialog ? '原生弹窗' : '下载') + '，请勿重复操作', 'unverified');
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
  }
}
