// Chrome for Testing 158+ exposes real toolbar actions and native SIDE_PANEL targets through CDP.
import { setTimeout as pause } from 'node:timers/promises';

async function waitFor(check, timeout) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await pause(90);
  } while (Date.now() < deadline);
  return undefined;
}

async function until(check, description, timeout = 12000) {
  const value = await waitFor(check, timeout);
  if (value) return value;
  throw Error('Timed out waiting for ' + description);
}

export async function openRealPanel(context, targetPage, extensionId) {
  const browser = context.browser();
  if (!browser) throw Error('The native side panel test requires a browser CDP session');
  const cdp = await browser.newBrowserCDPSession();
  const initialUrl = targetPage.url();
  const extensionRoot = 'chrome-extension://' + extensionId + '/';
  const sideUrl = extensionRoot + 'sidepanel.html';
  const list = async () => (await cdp.send('Target.getTargets', { filter: [{}] })).targetInfos;
  let targetId,
    sessionId,
    disposed = false,
    serial = 0;
  const started = Date.now(),
    attempts = [],
    targetEvents = [],
    pending = new Map();
  const worker = () => context.serviceWorkers().find((w) => w.url().startsWith(extensionRoot));
  async function workerState() {
    const current = worker();
    if (!current) return { seen: false };
    try {
      return await current.evaluate(
        async (url) => ({
          seen: true,
          listening: chrome.action.onClicked.hasListeners(),
          panels: (
            await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], documentUrls: [url] })
          ).length,
        }),
        sideUrl,
      );
    } catch (error) {
      return { seen: true, error: error.message };
    }
  }
  const observeTarget = ({ targetInfo: t }) => {
    if (!t.url.startsWith(extensionRoot) && t.type !== 'tab') return;
    const item = [t.type, t.targetId, t.url, t.embedderData?.tabActive];
    if (JSON.stringify(targetEvents.at(-1)) === JSON.stringify(item)) return;
    targetEvents.push(item);
    if (targetEvents.length > 8) targetEvents.shift();
  };
  const onMessage = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message),
      entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    const error =
      message.error?.message ||
      message.result?.exceptionDetails?.exception?.description ||
      message.result?.exceptionDetails?.text;
    if (error) entry.reject(Error(error));
    else entry.resolve(message.result?.result?.value);
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    cdp.off('Target.targetCreated', observeTarget);
    cdp.off('Target.targetInfoChanged', observeTarget);
    cdp.off('Target.receivedMessageFromTarget', onMessage);
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(Error('Side panel detached'));
    }
    pending.clear();
    if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    await cdp.detach().catch(() => {});
  };
  const diagnostics = async (message) => {
    let targets;
    try {
      targets = (await list()).map((t) => [t.type, t.url, t.embedderData?.tabActive]);
    } catch (error) {
      targets = error.message;
    }
    return Error(
      message +
        ' ' +
        JSON.stringify({
          page: targetPage.url(),
          targetId,
          elapsedMs: Date.now() - started,
          attempts,
          targets,
          worker: await workerState(),
          targetEvents,
        }),
    );
  };
  const currentTab = async () => {
    if (targetPage.isClosed() || targetPage.url() !== initialUrl)
      throw Error('Fixture tab navigated during initial grant');
    const active = (await list()).filter(
      (t) => t.type === 'tab' && t.url === initialUrl && t.embedderData?.tabActive,
    );
    if (active.length > 1) throw Error('Several active tabs match the fixture URL');
    return active[0]?.targetId;
  };
  const trigger = async () => {
    await targetPage.bringToFront();
    const exact = await until(currentTab, 'the active fixture tab', 3500);
    if (targetId && targetId !== exact) throw Error('The original fixture tab changed');
    targetId = exact;
    await cdp.send('Extensions.triggerAction', { id: extensionId, targetId });
    attempts.push(Date.now() - started);
  };
  const evaluate = async (fn, arg) => {
    if (disposed || !sessionId || typeof fn !== 'function')
      throw Error('Side panel CDP session is closed');
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('Timed out evaluating side panel'));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      const expression =
        '(' + fn.toString() + ')(' + (arg === undefined ? 'undefined' : JSON.stringify(arg)) + ')';
      const message = JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      });
      cdp.send('Target.sendMessageToTarget', { sessionId, message }).catch((error) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
    });
  };
  try {
    cdp.on('Target.targetCreated', observeTarget);
    cdp.on('Target.targetInfoChanged', observeTarget);
    cdp.on('Target.receivedMessageFromTarget', onMessage);
    await cdp.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
    // A cold MV3 worker's CDP target can exist before its toolbar listener is installed.
    // A sleeping warm worker is woken by triggerAction, so readiness polling must stay bounded.
    await waitFor(async () => (await workerState()).listening, 2200);
    let panel;
    for (const windowMs of [1800, 3200, 5000]) {
      await trigger();
      panel = await waitFor(
        async () => (await list()).find((t) => t.type === 'page' && t.url === sideUrl),
        windowMs,
      );
      if (panel) break;
    }
    if (!panel) throw Error('No native side panel target appeared after bounded toolbar grants');
    ({ sessionId } = await cdp.send('Target.attachToTarget', {
      targetId: panel.targetId,
      flatten: false,
    }));
    await until(
      () =>
        evaluate(
          async () =>
            (
              await chrome.runtime.getContexts({
                contextTypes: ['SIDE_PANEL'],
                documentUrls: [location.href],
              })
            ).length > 0,
        ),
      'a genuine SIDE_PANEL extension context',
      6000,
    );
  } catch (error) {
    const detailed = await diagnostics(error.message);
    await dispose();
    throw detailed;
  }
  const waitBound = async (origin) => {
    const check = () =>
      evaluate(
        (expected) =>
          document.querySelector('.target span:nth-child(2)')?.textContent === expected &&
          !!document.querySelector('textarea:not(:disabled)'),
        origin,
      );
    try {
      await until(check, 'current page origin ' + origin, 6500);
    } catch (error) {
      const detailed = await diagnostics(error.message);
      await dispose();
      throw detailed;
    }
  };
  const clickButton = (name) =>
    until(
      () =>
        evaluate((label) => {
          const b = [...document.querySelectorAll('button:not(:disabled)')].find(
            (b) => b.textContent.trim() === label,
          );
          if (!b) return false;
          b.click();
          return true;
        }, name),
      'enabled button ' + name,
    );
  const fillGoal = async (text) =>
    until(
      () =>
        evaluate((value) => {
          const field = document.querySelector('textarea[aria-label="任务目标"]');
          if (!field || field.disabled) return false;
          field.focus();
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }, text),
      'goal input',
    );
  return { evaluate, clickButton, fillGoal, waitBound, dispose };
}
