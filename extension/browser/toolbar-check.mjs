// Verifies the production extension's actual toolbar action and SIDE_PANEL document.
// Run after npm run build, with TABPILOT_CFT_EXECUTABLE pointing to a Chrome for Testing
// build that implements Extensions.triggerAction (tested on 158).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openRealPanel } from '../../tests/modern-panel.mjs';

const dir = await mkdtemp(join(tmpdir(), 'tabpilot-toolbar-'));
const ext = fileURLToPath(new URL('../../.output/chrome-mv3', import.meta.url));
const server = createServer((_, res) =>
  res.end('<!doctype html><title>Authorized test tab</title><p>Tab Pilot, local fixture</p>'),
);
let context;
async function until(check, description) {
  const end = Date.now() + 12000;
  do {
    const value = await check();
    if (value) return value;
    await pause(100);
  } while (Date.now() < end);
  throw Error('Timed out waiting for ' + description);
}
try {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    executablePath: process.env.TABPILOT_CFT_EXECUTABLE || chromium.executablePath(),
    headless: true,
    timeout: 16000,
    args: [
      '--enable-unsafe-extension-debugging',
      '--disable-extensions-except=' + ext,
      '--load-extension=' + ext,
    ],
  });
  const worker =
    context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  const id = new URL(worker.url()).hostname,
    p = context.pages()[0];
  await p.goto('http://127.0.0.1:' + server.address().port);
  const pageSession = await context.newCDPSession(p),
    { targetInfo } = await pageSession.send('Target.getTargetInfo');
  const browser = context.browser();
  const cdp = browser ? await browser.newBrowserCDPSession() : pageSession;
  const version = await cdp.send('Browser.getVersion');
  const panel = () =>
    worker.evaluate(
      async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] }))[0] || null,
    );
  assert.equal(await panel(), null);
  assert.equal(await p.locator('html').getAttribute('data-tabpilot-document'), null);
  const tabTargets = (await cdp.send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] }))
    .targetInfos;
  const target = tabTargets.find((t) => t.url === p.url()) || tabTargets.find((t) => t.type === 'tab');
  assert.ok(target, JSON.stringify({ targetInfo, tabTargets }));
  const trigger = () => cdp.send('Extensions.triggerAction', { id, targetId: target.targetId });
  await trigger();
  const first = await until(panel, 'first side panel');
  assert.equal(await p.locator('html').getAttribute('data-tabpilot-document'), null);
  assert.equal(first.documentUrl, 'chrome-extension://' + id + '/sidepanel.html');
  const windowId = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].windowId,
  );
  const origin = new URL(p.url()).origin;
  const drive = await openRealPanel(context, p, id);
  await drive.waitBound(origin);
  await drive.fillGoal('仅验证输入');
  assert.equal(await drive.evaluate(() => document.querySelector('textarea').value), '仅验证输入');
  const selected = () => drive.evaluate(() => document.querySelector('[aria-label="历史对话"]').value);
  const targetOrigin = () => drive.evaluate(() => document.querySelector('.target span:nth-child(2)').textContent);
  const firstChat = await selected();
  await drive.clickButton('新对话');
  await until(async () => (await selected()) !== firstChat && (await targetOrigin()) === origin, 'new chat sees current page');
  assert.equal(await drive.evaluate(() => [...document.querySelectorAll('button')].some(b => /授权/.test(b.textContent))), false);
  const twin = await context.newPage();
  const otherOrigin = origin.replace('127.0.0.1', 'localhost');
  await twin.goto(otherOrigin);
  await twin.bringToFront();
  await drive.waitBound(otherOrigin);
  assert.equal(await twin.locator('html').getAttribute('data-tabpilot-document'), null);
  await twin.goto('chrome://version');
  await until(async () => await targetOrigin() === '当前没有可操作的网页', 'Chrome internal page excluded');
  await p.bringToFront();
  await drive.waitBound(origin);
  await drive.clickButton('发送');
  await until(() => p.locator('html').getAttribute('data-tabpilot-document'), 'automatic binding on send');
  await twin.close();
  await drive.dispose();
  await worker.evaluate(async (windowId) => chrome.sidePanel.close({ windowId }), windowId);
  await until(async () => !(await panel()), 'panel close');
  await trigger();
  const second = await until(panel, 'reopened side panel');
  assert.notEqual(second.documentId, first.documentId);
  const reopened = await openRealPanel(context, p, id);
  await reopened.waitBound(origin);
  await reopened.dispose();
  console.log(
    version.product +
      ' production toolbar/side panel: automatic page selection, idle tabs untouched, restricted page, binding on send and reopen passed.',
  );
} finally {
  await context?.close();
  if (server.listening) await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
}
