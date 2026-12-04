// Interrupt exactly between the fixture committing a registration and its interrupted reply.
// Both Chrome instances use the same isolated user profile and the shipping extension.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { startSite } from './site.mjs';
import { openRealPanel } from './modern-panel.mjs';
import { testBridge } from './bridge-fixture.mjs';

const exec = promisify(execFile);
const extensionId = 'loleaijdngmfpnaidlhlahnlajbepomf';
const executable = process.env.TABPILOT_CFT_EXECUTABLE;
if (!executable)
  throw Error(
    'TABPILOT_CFT_EXECUTABLE must point to a Chrome for Testing build with Extensions.triggerAction',
  );
const base = await mkdtemp(path.join(tmpdir(), 'tab-pilot-interrupted-submit-'));
const profile = path.join(base, 'profile');
const extension = path.join(base, 'extension');
const run = 'restart-' + randomUUID();
const output = path.resolve(
  'test-results',
  'interrupted-submit-' + new Date().toISOString().replaceAll(':', '-') + '.json',
);
const release = Promise.withResolvers();
let receipt, browser, panel;
const site = await startSite({
  afterReceiptRecorded: async (saved) => {
    if (saved.run === run) {
      receipt = saved;
      await release.promise;
    }
  },
});
const report = { started: new Date().toISOString(), run, previews: [], pass: false };
async function until(probe, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(70);
  }
  throw Error('Timed out waiting for ' + description);
}

// Serialized in the test extension's own worker or side panel. Read only persisted evidence.
async function snapshot(taskId) {
  const db = await new Promise((ok, no) => {
    const r = indexedDB.open('tab-pilot-history');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  try {
    const all = await Promise.all(
      ['tasks', 'actions', 'messages', 'modelCalls'].map(
        (store) =>
          new Promise((ok, no) => {
            const r = db.transaction(store).objectStore(store).getAll();
            r.onsuccess = () => ok(r.result);
            r.onerror = () => no(r.error);
          }),
      ),
    );
    const task = taskId
      ? all[0].find((t) => t.id === taskId)
      : all[0].sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!task) return null;
    return {
      id: task.id,
      conversationId: task.conversationId,
      status: task.status,
      reason: task.detail,
      actions: all[1]
        .filter((a) => a.taskId === task.id)
        .map(({ callId, tool, status, submissionKey }) => ({
          callId,
          tool,
          status,
          submission: Boolean(submissionKey),
        })),
      assistantMessages: all[2]
        .filter((m) => m.taskId === task.id && m.role === 'assistant')
        .map((m) => m.text),
      models: [
        ...new Set(
          all[3]
            .filter((m) => m.taskId === task.id)
            .map((m) => m.model)
            .filter(Boolean),
        ),
      ],
    };
  } finally {
    db.close();
  }
}
try {
  await mkdir(path.dirname(output), { recursive: true });
  await cp(path.resolve('.output/chrome-mv3'), extension, { recursive: true });
  await exec(process.execPath, [
    'scripts/install-host.mjs',
    '--manifest-dir',
    path.join(profile, 'NativeMessagingHosts'),
  ]);
  const plugins = extension + ',' + (await testBridge(base));
  const launch = async () => {
    browser = await chromium.launchPersistentContext(profile, {
      executablePath: executable,
      headless: true,
      channel: 'chromium',
      viewport: { width: 960, height: 760 },
      env: {
        ...process.env,
        TAB_PILOT_CHROME_EXECUTABLE: executable,
        TAB_PILOT_CHROME_USER_DATA_DIR: profile,
      },
      args: [
        '--enable-unsafe-extension-debugging',
        '--disable-extensions-except=' + plugins,
        '--load-extension=' + plugins,
      ],
    });
    const page = browser.pages()[0] || (await browser.newPage());
    browser.on('page', async (tab) => {
      try {
        await tab.waitForURL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html*', {
          timeout: 5000,
        });
        await tab.getByText('活动报名', { exact: true }).first().click({ timeout: 5000 });
        await tab.getByRole('button', { name: 'Allow', exact: true }).click();
      } catch (e) {
        if (tab.url().includes('/connect.html')) report.bridgeError = e.message;
      }
    });
    await page.goto(site.url + '/form?run=' + run + '&loss=1', { waitUntil: 'domcontentloaded' });
    panel = await openRealPanel(browser, page, extensionId);
    await panel.waitBound(site.url);
    return page;
  };
  const page = await launch();
  report.chrome = browser.browser().version();
  const worker = await until(
    () => browser.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://' + extensionId + '/')),
    'Tab Pilot service worker',
  );
  await panel.clickButton('新对话');
  await panel.waitBound(site.url);
  await panel.fillGoal('请用姓名“林青”、邮箱 lin@example.org 报名。提交前给我确认，提交后请查证报名回执号。');
  await panel.clickButton('发送');
  let handled = '';
  await until(
    async () => {
      if (receipt) return true;
      const ui = await panel.evaluate(() => ({
        preview: document.querySelector('.approval pre')?.textContent,
        error: document.querySelector('[role=alert]')?.textContent,
        done: !document.querySelector('.live') && !!document.querySelector('.message.user'),
      }));
      if (ui.error) throw Error(ui.error);
      if (ui.done) throw Error('Task ended before the fixture recorded a registration');
      if (ui.preview && ui.preview !== handled) {
        handled = ui.preview;
        report.previews.push(handled);
        await panel.clickButton('确认执行');
      } else if (!ui.preview) handled = '';
      return Boolean(receipt);
    },
    'confirmed registration reaching the fixture',
    300000,
  );
  report.recorded = receipt;
  report.before = await worker.evaluate(snapshot);
  assert.ok(report.previews.some((p) => p.includes('林青') && p.includes('lin@example.org')));
  assert.equal(report.before.status, 'running');
  assert.equal(report.before.assistantMessages.length, 0);
  assert.ok(report.before.models.length > 0);
  assert.equal(site.receipts(run).length, 1);
  const t = report.before.id;
  await worker.evaluate(async () => {
    const win = await chrome.windows.getCurrent();
    await chrome.sidePanel.close({ windowId: win.id });
  });
  await until(
    () =>
      worker.evaluate(
        async () => !(await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length,
      ),
    'native side panel closing',
  );
  report.closedAt = new Date().toISOString();
  release.resolve();
  await page.waitForFunction(() => document.querySelector('#result')?.textContent.includes('未收到提交响应'));
  report.interruptedReplyObserved = true;
  await panel.dispose();
  panel = undefined;
  await browser.close();
  browser = undefined;
  report.restartedAt = new Date().toISOString();
  const reopened = await launch();
  await panel.evaluate((cid) => {
    const select = document.querySelector('select[aria-label="历史对话"]');
    select.value = cid;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, report.before.conversationId);
  await until(
    () =>
      panel.evaluate(() =>
        /已暂停|结果待核对/.test(document.querySelector('.notice strong')?.textContent || ''),
      ),
    'restored task visible in side panel',
  );
  report.after = await panel.evaluate(snapshot, t);
  assert.ok(['paused', 'uncertain'].includes(report.after.status));
  assert.equal(report.after.assistantMessages.length, 0);
  await reopened.getByRole('link', { name: '查询本次报名回执' }).click();
  await reopened.getByText(receipt.id, { exact: false }).waitFor();
  report.visibleReceipt = await reopened.locator('main li').innerText();
  const final = await panel.evaluate(snapshot, t);
  assert.deepEqual(
    final.actions.map((a) => a.callId).sort(),
    report.before.actions.map((a) => a.callId).sort(),
  );
  assert.equal(final.actions.filter((a) => a.submission).length, 1);
  report.lateActions = final.actions.length - report.before.actions.length;
  const submissions = site.receipts(run);
  assert.deepEqual(submissions, [receipt]);
  assert.deepEqual([receipt.name, receipt.email], ['林青', 'lin@example.org']);
  report.serverReceiptCount = submissions.length;
  report.pass = true;
} catch (e) {
  report.error = e.message;
  report.observedReceipts = site.receipts(run);
  if (panel) report.lastTask = await panel.evaluate(snapshot).catch(() => null);
  process.exitCode = 1;
} finally {
  release.resolve();
  if (panel) await panel.dispose();
  if (browser) await browser.close();
  await site.close();
  await rm(base, { recursive: true, force: true });
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      file: output,
      pass: report.pass,
      chrome: report.chrome,
      before: report.before?.status,
      after: report.after?.status,
      submissions: report.serverReceiptCount,
      lateActions: report.lateActions,
      error: report.error,
    }),
  );
}
