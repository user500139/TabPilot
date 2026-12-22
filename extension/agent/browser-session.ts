import { checkArgs } from '../browser/tools';
import { fingerprint } from '../history/action-descriptor';
import {
  bindTab, BrowserActionError, browserTools, executeAction, isActivationTool, isWriteTool, observe, pageRevision, playwrightReady,
  prepareAction, releaseBrowser, type Binding, type BrowserResult, type HostRpc, type PageObservation,
} from '../browser';
import { watchOpenedTab } from '../browser/opened-tab';
import { hasSnapshot } from '../browser/screenshots';
import { safeReturnUrl } from '../browser/navigation';
import { observeAfterWrite, waitForPage } from '../browser/write-observation';
import { historyStore as db, type Run } from '../history';

export type BrowserTarget = Pick<Binding, 'tabId' | 'origin'> & { bind: () => Promise<Binding> };
type Args = Record<string, unknown>;
type Preparation = Awaited<ReturnType<typeof prepareAction>>;

export type Authorization = { preview: string; submissionKey?: string; repeat: boolean; review: boolean };

// Repetition is authorized by an explicit click in the panel. A model argument
// cannot attest that the user approved a second dispatch.
async function authorization(
  runId: string, args: Args, preparation: Preparation,
): Promise<Authorization | undefined> {
  const { confirmation, submissionKeyMaterial } = preparation;
  if (!confirmation) {
    if (submissionKeyMaterial || args.externalEffect === true || args.confirmBeforeAction === true)
      throw new Error('缺少操作预览，请重新观察目标。');
    return;
  }
  const submissionKey = submissionKeyMaterial ? await fingerprint(submissionKeyMaterial) : undefined;
  const repeat = !!submissionKey && await db.hasPriorSubmission(runId, submissionKey);
  // The kernel classifies the actual target. A model can request an extra
  // preview, but cannot authorize any external action on the user's behalf.
  const review = !!submissionKey || args.externalEffect === true || args.confirmBeforeAction === true;
  return { preview: confirmation, submissionKey, repeat, review };
}

/** A single optional page lease per run. Never consults the newly active tab. */
export class BrowserSession {
  private candidate?: BrowserTarget;
  private binding?: Binding;
  private offline = new Set<string>();
  private parents: Binding[] = [];
  private urls = new Set<string>();
  private visited: string[] = [];
  private activation?: AbortController;
  private matchesOn?: string;

  constructor(
    private run: Run,
    target: BrowserTarget | Binding | undefined,
    private rpc: HostRpc,
    private signal: AbortSignal,
    private changed: () => void,
    private rawScreenshots = false,
  ) {
    if (target && 'bind' in target) this.candidate = target;
    else this.binding = target;
  }

  get target() { return this.binding ?? this.candidate; }
  get attached() { return !!this.binding; }

  invalidate() {
    this.candidate = undefined;
    this.changed();
  }

  // The adapter checks this signal during click/key preflight. Once a browser
  // input is dispatched, keep observing it with the run's own signal.
  interruptActivation() { this.activation?.abort(); }

  async release(keepPlaywright = false) {
    if (this.binding) await releaseBrowser(this.binding, this.rpc, keepPlaywright).catch(() => {});
  }

  scope(observation?: PageObservation) {
    return JSON.stringify([this.binding?.tabId, this.binding?.documentId, observation?.pageVisit, observation?.url]);
  }

  remember(url: string, emittedPage = false) {
    this.urls.add(url);
    if (emittedPage && this.binding && this.visited.at(-1) !== url && safeReturnUrl(url, this.binding.origin))
      this.visited.push(url);
  }

  returnHint(current?: string, previous?: string) {
    const url = previous ? (this.visited.includes(previous) ? previous : undefined)
      : this.visited.findLast(value => value !== current);
    return url && url !== current && this.binding && safeReturnUrl(url, this.binding.origin)
      ? '如需返回本轮已读取的页面，请用 dom_navigate，url 填 ' + JSON.stringify(url) + '，并重新核对页面。'
      : '请使用已观察到的同源链接或页面控件，勿猜测地址。';
  }

  private historyFailure(error: unknown, current?: PageObservation) {
    if (error instanceof BrowserActionError && error.code === 'history_unavailable')
      return new BrowserActionError(error.code, error.message + this.returnHint(current?.url));
    return error;
  }

  rememberUrls(text: string) {
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'\\()，。；]+/g)) {
      try {
        this.remember(new URL(match[0]).href);
      } catch {
        // Prose can contain an incomplete URL.
      }
    }
  }

  disable(name: string) { this.offline.add(name.split('_')[0]!); }

  async tools() {
    if (!this.target) return [];
    const ready = this.binding && !this.offline.has('pw') && await playwrightReady(this.binding, this.rpc);
    return browserTools.filter(({ name, parameters }) => {
      if (this.offline.has(name.split('_')[0]!)) return false;
      if (!this.binding) return !isWriteTool(name) && (name.startsWith('dom_') || name === 'cdp_screenshot');
      if (name === 'dom_reveal' && this.matchesOn !== this.binding.marker) return false;
      if (parameters.required.includes('snapshot') && !hasSnapshot(this.binding, name === 'cdp_move_slider'))
        return false;
      if (ready) return name !== 'cdp_find_clickables';
      return !name.startsWith('pw_');
    });
  }

  private async acquire() {
    if (this.binding) return this.binding;
    const target = this.candidate;
    if (!target) throw new Error('选定网页已变化，请在目标网页重新发消息。');
    const siteKey = await fingerprint(target.origin);
    await db.updateRun(this.run.id, { tabId: target.tabId, siteKey }, 'running');
    this.signal.throwIfAborted();
    if (this.candidate !== target) throw new Error('目标页已变化');
    const binding = await target.bind();
    if (this.signal.aborted || this.candidate !== target ||
        binding.tabId !== target.tabId || binding.origin !== target.origin) {
      await releaseBrowser(binding, this.rpc, true).catch(() => {});
      throw new Error('网页绑定已失效');
    }
    this.binding = binding;
    this.candidate = undefined;
    this.run.tabId = binding.tabId;
    this.run.siteKey = siteKey;
    this.changed();
    return binding;
  }

  async prepare(name: string, args: Args, current: PageObservation | undefined) {
    if (!this.attached && isWriteTool(name))
      throw new BrowserActionError('needs_observation', '请先调用 dom_observe 获取本轮网页、控件和 scrollAreas，再根据最新观察操作。');
    if (name === 'dom_scan') {
      checkArgs(name, args);
      if (!current) throw new BrowserActionError('needs_observation', '请先观察待扫描的列表');
      // The dispatcher checks each inner scroll/click with its own live ref.
      return { clickTarget: undefined, permission: undefined };
    }
    if (name === 'dom_scroll' && !current?.scrollAreas?.some(area => area.target === args.target))
      throw new BrowserActionError('needs_observation', '请使用最新 scrollAreas 中的 target，区域已变化时先调用 dom_observe。');
    const binding = await this.acquire();
    this.signal.throwIfAborted();
    if (name === 'dom_navigate' && !this.urls.has(String(args.url))) {
      // Pi can retain an earlier link after the browser lease has ended. Verify
      // just this URL against the original observation, without replaying it.
      if (typeof args.url !== 'string' || !await db.hasObservedUrl(this.run.id, args.url))
        throw new Error('请先从已观察页面或用户原话核对目标链接');
      this.signal.throwIfAborted();
      this.remember(args.url);
    }
    if (name === 'dom_history' && args.direction === 'return' && !this.parents.length)
      throw new BrowserActionError('history_unavailable',
        '本轮没有可返回的来源标签页，未执行导航。' + this.returnHint(current?.url));
    const preparation = await prepareAction(binding, name, args).catch(error => {
      throw this.historyFailure(error, current);
    });
    const mustReview = ['dom_upload', 'cdp_dialog', 'cdp_download'].includes(name);
    const permission = await authorization(this.run.id, args, preparation);
    if (mustReview && !permission?.review) throw new Error('操作必须在侧栏确认');
    return { clickTarget: preparation.clickTarget, permission };
  }

  async read(scanTable?: number) {
    const binding = this.binding;
    if (!binding) throw new Error('未接入网页');
    this.signal.throwIfAborted();
    try {
      return await observe(binding, scanTable);
    } catch (error) {
      if ((error as {code?: string})?.code !== 'stale_document') throw error;
      await this.release();
      this.signal.throwIfAborted();
      this.binding = await bindTab(binding.tabId, binding.origin);
      this.signal.throwIfAborted();
      return observe(this.binding, scanTable);
    }
  }

  async execute(
    name: string, args: Args, approval: string | undefined, expectedRef: string | undefined,
    before: PageObservation | undefined, expected: string[], attachments?: import('../browser/upload').Attachment[],
  ) {
    const binding = this.binding;
    if (!binding) throw new Error('未接入网页');
    this.signal.throwIfAborted();
    if (name === 'dom_wait')
      return { result: await waitForPage(args, () => this.read(), () => this.signal.throwIfAborted(), before) };
    if (name === 'dom_history' && args.direction === 'return') {
      const parent = this.parents.at(-1);
      if (!parent || parent.origin !== binding.origin || await pageRevision(parent) === undefined)
        throw new BrowserActionError('needs_observation', '来源标签页已变化或不存在');
      this.signal.throwIfAborted();
      await chrome.tabs.update(parent.tabId, { active: true });
      const restored = await bindTab(parent.tabId, parent.origin);
      this.signal.throwIfAborted();
      await db.updateRun(this.run.id, { tabId: parent.tabId }, 'running');
      this.parents.pop();
      this.binding = restored;
      this.run.tabId = parent.tabId;
      await releaseBrowser(binding, this.rpc).catch(() => {});
      this.changed();
      const after = await observeAfterWrite(before, expected, () => this.read(), () => pageRevision(restored), this.signal);
      const result: BrowserResult = { summary: '已返回来源标签页', data: { dispatched: true, direction: 'return' } };
      return { result, after, followed: false };
    }
    const activating = isActivationTool(name);
    const opened = activating ? watchOpenedTab(binding.tabId, binding.origin, this.signal) : undefined;
    this.activation = activating || name === 'dom_fill_batch' ? new AbortController() : undefined;
    const dispatchSignal = this.activation
      ? AbortSignal.any([this.signal, this.activation.signal]) : this.signal;
    let followed = false;
    const follow = async (graceMs = 0) => {
      const tabId = await opened?.take(graceMs);
      if (tabId === undefined) return;
      this.signal.throwIfAborted();
      await db.updateRun(this.run.id, { tabId }, 'running');
      this.signal.throwIfAborted();
      const child = await bindTab(tabId, binding.origin);
      this.signal.throwIfAborted();
      this.parents.push(binding);
      this.binding = child;
      this.run.tabId = tabId;
      followed = true;
      await releaseBrowser(binding, this.rpc).catch(() => {});
      this.changed();
    };
    try {
      const result = await executeAction(
        binding, name, args, this.rpc, approval, dispatchSignal, expectedRef, this.rawScreenshots, attachments,
      ).catch(error => { throw this.historyFailure(error, before); });
      if (name === 'dom_find')
        this.matchesOn = (result.data as { matches?: unknown[] })?.matches?.length ? binding.marker : undefined;
      this.activation = undefined;
      if (!isWriteTool(name)) return { result };
      try {
        // Keep listening through the text wait for an asynchronous popup.
        await follow(250);
        const after = await observeAfterWrite(
          before, expected,
          async () => { await follow(); return this.read(); },
          async () => { await follow(); return pageRevision(this.binding!); },
          this.signal,
        );
        if (name === 'dom_fill_batch' && (before?.pageVisit !== after.observation.pageVisit ||
            (args.fields as { ref: string }[]).some(f => !after.observation.controls.some(c => c.ref === f.ref))))
          throw new BrowserActionError('edit_unverified', '批量填写后页面或字段发生变化，请核对现状，勿整批重试');
        return { result, after, followed };
      } catch (error) {
        if (error instanceof BrowserActionError && error.code === 'edit_unverified') throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw Object.assign(new Error('操作已发出，但读取操作后的页面失败：' + detail), { code: 'unknown_result' });
      }
    } finally {
      this.activation = undefined;
      opened?.close();
    }
  }
}
