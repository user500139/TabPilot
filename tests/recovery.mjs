import { testBridge } from './bridge-fixture.mjs';
// Exercise the production panel/worker against a private site. Fault injection exists only
// in the temporary copy of the unpacked extension. Every selection comes from the real model.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { startSite } from './site.mjs';

const exec = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await sleep(100);
  }
  throw Error('等待断言超时');
}

function installFaults() {
  const t = (globalThis.tabPilotTest = { mode: 'normal', family: null, denied: [], held: [] });
  const script = chrome.scripting.executeScript.bind(chrome.scripting);
  chrome.scripting.executeScript = (details, ...extra) => {
    const [step, , args] = details.args || [];
    const name = args?.action;
    if (
      t.mode === 'fail-family' &&
      step === 'prepare' &&
      ['dom_click', 'cdp_click', 'pw_click'].includes(name)
    ) {
      const family = name.split('_')[0];
      t.family ??= family;
      if (family === t.family) {
        t.denied.push(name);
        return Promise.resolve([
          {
            frameId: 0,
            documentId: details.target.documentIds?.[0],
            result: {
              ok: false,
              code: 'executor_unavailable',
              message: family + ' 执行器暂时离线。该动作尚未发出，页面没有变化；其他执行器仍可用。',
            },
          },
        ]);
      }
    }
    return script(details, ...extra);
  };
  // Hold a model request until the driver has stopped the task or moved the tab to another origin.
  // Release it through the original native port, producing an actual late model response.
  const connect = chrome.runtime.connectNative.bind(chrome.runtime);
  chrome.runtime.connectNative = (...args) => {
    const port = connect(...args);
    return {
      onMessage: port.onMessage,
      onDisconnect: port.onDisconnect,
      disconnect: () => port.disconnect(),
      postMessage: (message) => {
        // Pause after the lazy first observation so the test exercises a bound target.
        if (t.mode === 'hold' && message.method === 'model.turn' &&
            message.params.input.some(item => item.type === 'function_call_output'))
          t.held.push(() => port.postMessage(message));
        else port.postMessage(message);
      },
    };
  };
}

const site = await startSite();
const temp = await mkdtemp(path.join(tmpdir(), 'tab-pilot-recovery-'));
const extension = path.join(temp, 'ext'),
  profile = path.join(temp, 'profile');
const output = path.resolve(
  'test-results',
  'recovery-' + new Date().toISOString().replaceAll(':', '-') + '.json',
);
const report = { started: new Date().toISOString(), cases: [] };
const id = 'loleaijdngmfpnaidlhlahnlajbepomf';
let browser;
try {
  await mkdir(path.dirname(output), { recursive: true });
  await cp(path.resolve('.output/chrome-mv3'), extension, { recursive: true });
  const manifestPath = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const workerPath = path.join(extension, manifest.background.service_worker);
  await writeFile(
    workerPath,
    '(' + installFaults.toString() + ')();\n' + (await readFile(workerPath, 'utf8')),
  );
  await exec(process.execPath, [
    'scripts/install-host.mjs',
    '--manifest-dir',
    path.join(profile, 'NativeMessagingHosts'),
  ]);
  const bridge = await testBridge(temp);
  const plugins = bridge ? extension + ',' + path.resolve(bridge) : extension;
  const executable = process.env.TAB_PILOT_CHROME_EXECUTABLE || chromium.executablePath();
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
    args: ['--disable-extensions-except=' + plugins, '--load-extension=' + plugins],
  });
  report.chrome = browser.browser().version();
  const target = browser.pages()[0] || (await browser.newPage());
  const twin = await browser.newPage();
  const panel = await browser.newPage();
  await panel.goto('chrome-extension://' + id + '/sidepanel.html');
  const worker = await until(() => browser.serviceWorkers().find((w) => w.url().includes(id)));
  const portalErrors = [];
  browser.on('page', async (tab) => {
    try {
      await tab.waitForURL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html*', {
        timeout: 8000,
      });
      await tab
        .getByText(await target.title(), { exact: true })
        .first()
        .click({ timeout: 10000 });
      await tab.getByRole('button', { name: 'Allow', exact: true }).click();
    } catch (e) {
      if (tab.url().includes('/connect.html')) portalErrors.push(e.message);
    }
  });
  const configure = (mode) =>
    worker.evaluate((m) => {
      Object.assign(globalThis.tabPilotTest, { mode: m, family: null, denied: [] });
    }, mode);
  const readState = () =>
    panel.evaluate(async () => {
      const db = await new Promise((ok, no) => {
        const q = indexedDB.open('tab-pilot-history');
        q.onsuccess = () => ok(q.result);
        q.onerror = () => no(q.error);
      });
      try {
        const all = await Promise.all(
          ['tasks', 'actions', 'messages', 'modelCalls'].map(
            (s) =>
              new Promise((ok, no) => {
                const q = db.transaction(s).objectStore(s).getAll();
                q.onsuccess = () => ok(q.result);
                q.onerror = () => no(q.error);
              }),
          ),
        );
        const task = all[0].sort((a, b) => b.createdAt - a.createdAt)[0];
        if (!task) return;
        const actions = all[1]
          .filter((a) => a.taskId === task.id)
          .sort((a, b) => a.createdAt - b.createdAt)
          .map(({ tool, status, result }) => ({ tool, status, summary: result?.summary }));
        const messages = all[2].filter((m) => m.taskId === task.id && m.role === 'assistant');
        const calls = all[3].filter((m) => m.taskId === task.id);
        return {
          id: task.id,
          status: task.status,
          detail: task.detail,
          actions,
          answer: messages.at(-1)?.text,
          calls: calls.length,
          models: [...new Set(calls.map((c) => c.model).filter(Boolean))],
        };
      } finally {
        db.close();
      }
    });
  async function launch(run, mode) {
    const url = site.url + '/products?run=' + run + '&seed=1&variant=plain';
    await target.goto(url);
    await twin.goto(url);
    await target.locator('#min').fill('101');
    await twin.locator('#min').fill('975');
    await target.bringToFront();
    await panel.getByRole('button', { name: '新对话', exact: true }).evaluate((b) => b.click());
    await panel.waitForFunction(
      (origin) => document.querySelector('.target span:nth-child(2)')?.textContent === origin,
      site.url,
    );
    if (mode === 'fail-family') {
      await panel.getByRole('button', { name: '连接 Playwright', exact: true }).evaluate((b) => b.click());
      await until(() => panel.getByRole('button', { name: 'Playwright 已连接' }).count(), 47_000);
    }
    await panel
      .getByLabel('任务目标')
      .fill('保持已有筛选条件和排序，点击“应用筛选”。读取结果列表第一件商品的名称和价格并告诉我。');
    await configure(mode);
    const old = (await readState())?.id;
    await target.bringToFront();
    await panel.getByRole('button', { name: '发送', exact: true }).evaluate((b) => b.click());
    return until(async () => {
      const task = await readState();
      return task && task.id !== old ? task.id : false;
    });
  }

  const run = 'recovery-' + Date.now();
  const taskId = await launch(run, 'fail-family');
  const result = await until(async () => {
    const state = await readState();
    if (await panel.locator('.approval').count()) {
      await panel.getByRole('button', { name: '确认执行', exact: true }).evaluate((b) => b.click());
    }
    return state.id === taskId && !['running', 'awaiting_confirmation'].includes(state.status)
      ? state
      : false;
  }, 308_000);
  const fault = await worker.evaluate(() => ({
    family: tabPilotTest.family,
    denied: tabPilotTest.denied,
  }));
  const rows = site.searches(run);
  const first = rows.at(-1)?.items[0];
  const cleanedTwin =
    (await twin.locator('#min').inputValue()) === '975' &&
    (await twin.locator('#results li').count()) === 0;
  const originalDraft = (await target.locator('#min').inputValue()) === '101';
  const failIndex = result.actions.findIndex(
    (a) => a.status === 'failed' && a.tool.startsWith(fault.family + '_'),
  );
  const recovery = result.actions
    .slice(failIndex + 1)
    .find(
      (a) =>
        a.status === 'succeeded' &&
        ['dom_click', 'pw_click', 'cdp_click'].includes(a.tool) &&
        !a.tool.startsWith(fault.family + '_'),
    );
  const pass = Boolean(
    result.status === 'completed' &&
      result.models.length &&
      fault.denied.length &&
      failIndex >= 0 &&
      recovery &&
      cleanedTwin &&
      originalDraft &&
      first &&
      rows.every((r) => r.min === 101) &&
      result.answer.includes(first.label) &&
      result.answer.includes(first.value.slice(1)),
  );
  report.cases.push({
    scenario: 'model-tool-recovery',
    pass,
    ...result,
    fault,
    recovery: recovery?.tool,
    first,
    cleanedTwin,
    originalDraft,
    portalErrors,
  });

  for (const scenario of ['stop', 'cross-origin']) {
    const label = scenario + '-' + Date.now();
    const id = await launch(label, 'hold');
    await until(() => worker.evaluate(() => tabPilotTest.held.length > 0));
    const before = await readState();
    if (scenario === 'stop')
      await panel.getByRole('button', { name: '停止任务', exact: true }).evaluate((b) => b.click());
    else
      await target.goto(
        site.url.replace('127.0.0.1', 'localhost') + '/products?run=' + label + '&variant=plain',
      );
    const expected = scenario === 'stop' ? 'stopped' : 'paused';
    await until(async () => {
      const t = await readState();
      return t.id === id && t.status === expected;
    });
    await worker.evaluate(() => {
      tabPilotTest.mode = 'normal';
      for (const forward of tabPilotTest.held.splice(0)) forward();
    });
    const end = await until(async () => {
      const t = await readState();
      return t.id === id && t.calls > before.calls ? t : false;
    }, 52_000);
    const pass =
      end.status === expected &&
      !end.answer &&
      before.actions.length === 1 &&
      ['dom_observe', 'cdp_screenshot'].includes(before.actions[0].tool) &&
      JSON.stringify(end.actions) === JSON.stringify(before.actions) &&
      site.searches(label).length === 0;
    report.cases.push({ scenario, pass, ...end });
  }
  assert.equal(
    report.cases.every((c) => c.pass),
    true,
    '真实模型故障恢复或用户控制未达标',
  );
} catch (e) {
  report.error = e.message;
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await site.close();
  await rm(temp, { recursive: true, force: true });
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      file: output,
      cases: report.cases.map(({ scenario, pass, status, models, recovery }) => ({
        scenario,
        pass,
        status,
        models,
        recovery,
      })),
      error: report.error,
    }),
  );
}
