import { testBridge } from './bridge-fixture.mjs';
// Runs the shipped panel UI against a private fixture website and the real Native Messaging host.
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, cp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRealPanel } from './modern-panel.mjs';
import { startSite } from './site.mjs';
import assert from 'node:assert/strict';
const exec = promisify(execFile);
const fixture = await startSite();
const base = await mkdtemp(path.join(tmpdir(), 'tab-pilot-panel-'));
const id = 'loleaijdngmfpnaidlhlahnlajbepomf';
const modern = !!process.env.TABPILOT_CFT_EXECUTABLE;
const bridge = await testBridge(base);
const suite = process.argv[2] || 'smoke';
const results = [];
const output = path.resolve('test-results');
await mkdir(output, { recursive: true });
const reportFile = path.join(
  output,
  suite + '-' + new Date().toISOString().replaceAll(':', '-') + '.json',
);
const ext = path.join(base, 'extension');
await cp(path.resolve('.output/chrome-mv3'), ext, { recursive: true });
const extList = ext + ',' + bridge;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function session(index) {
  const profile = path.join(base, 'profile-' + index);
  await exec(process.execPath, [
    'scripts/install-host.mjs',
    '--manifest-dir',
    path.join(profile, 'NativeMessagingHosts'),
  ]);
  const executable =
    process.env.TABPILOT_CFT_EXECUTABLE ||
    process.env.TAB_PILOT_CHROME_EXECUTABLE ||
    chromium.executablePath();
  const ctx = await chromium.launchPersistentContext(profile, {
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
      '--disable-extensions-except=' + extList,
      '--load-extension=' + extList,
    ],
  });
  const target = ctx.pages()[0] || (await ctx.newPage());
  let panel;
  if (!modern) {
    const page = await ctx.newPage();
    await page.goto('chrome-extension://' + id + '/sidepanel.html');
    panel = {
      evaluate: (fn) => page.evaluate(fn),
      clickButton: (name) => page.getByRole('button', { name, exact: true }).and(page.locator(':enabled')).evaluate((b) => b.click()),
      fillGoal: (text) => page.getByLabel('任务目标').fill(text),
      waitBound: (origin) =>
        page.waitForFunction(
          (o) => document.querySelector('.target span:nth-child(2)')?.textContent === o,
          origin,
          { timeout: 8000 },
        ),
    };
  }
  let portalError = '';
  ctx.on('page', async (tab) => {
    try {
      await tab.waitForURL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html*', {
        timeout: 4500,
      });
      await tab
        .getByText(await target.title(), { exact: true })
        .first()
        .click({ timeout: 5000 });
      await tab.getByRole('button', { name: 'Allow', exact: true }).click();
    } catch (e) {
      if (tab.url().includes('/connect.html')) portalError = String(e);
    }
  });
  async function open(url) {
    try {
      await target.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    } catch {
      await target.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    }
    await target.bringToFront();
    if (modern) {
      await panel?.dispose();
      panel = await openRealPanel(ctx, target, id);
    }
    await panel.waitBound(fixture.url);
  }
  async function ask(goal, approve = true) {
    await panel.clickButton('新对话');
    await panel.waitBound(fixture.url);
    await panel.fillGoal(goal);
    await target.bringToFront();
    await panel.clickButton('发送');
    const previews = [];
    let handled = '';
    const deadline = Date.now() + 310000;
    while (Date.now() < deadline) {
      const state = await panel.evaluate(() => ({
        preview: document.querySelector('.approval pre')?.textContent,
        done: !document.querySelector('.live') && !!document.querySelector('.message.user'),
        error: document.querySelector('[role=alert]')?.textContent,
      }));
      if (state.error) throw Error(state.error);
      if (state.preview && state.preview !== handled) {
        previews.push(state.preview);
        handled = state.preview;
        await panel.clickButton(approve ? '确认执行' : '拒绝');
      } else if (!state.preview) handled = '';
      if (state.done) break;
      await wait(140);
    }
    const transcript = await panel.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const q = indexedDB.open('tab-pilot-history');
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
      const stores = ['tasks', 'actions', 'messages', 'modelCalls'];
      try {
        const data = await Promise.all(
          stores.map(
            (s) =>
              new Promise((r, j) => {
                const q = db.transaction(s).objectStore(s).getAll();
                q.onsuccess = () => r(q.result);
                q.onerror = () => j(q.error);
              }),
          ),
        );
        const task = data[0].sort((a, b) => b.createdAt - a.createdAt)[0];
        const actions = data[1]
          .filter((x) => x.taskId === task.id)
          .sort((a, b) => a.createdAt - b.createdAt);
        const messages = data[2].filter((x) => x.taskId === task.id && x.role === 'assistant');
        const calls = data[3].filter((x) => x.taskId === task.id);
        return {
          status: task.status,
          reason: task.detail,
          answer: messages[0]?.text || '',
          items: messages[0]?.data,
          actions: actions.map((a) => [a.tool, a.status, a.result?.summary]),
          models: [...new Set(calls.map((c) => c.model).filter(Boolean))],
          calls: calls.length,
          tokens: calls.reduce((acc, c) => acc + (c.inputTokens || 0) + (c.outputTokens || 0), 0),
        };
      } finally {
        db.close();
      }
    });
    return { ...transcript, previews, portalError };
  }
  return { open, ask, panel, target, ctx };
}

const catalogGoal =
  '请在网页中把价格范围筛选为 100 到 500 元，并按价格从低到高排序。给我前三件商品的名称、价格和完整链接，按网页排序逐项列出。';
const cases =
  suite === 'matrix'
    ? Array.from({ length: 5 }, (_, i) =>
        ['plain', 'rebuild', 'canvas', 'delay'].map((variant) => ({ seed: i + 1, variant })),
      ).flat()
    : suite === 'visual'
      ? [{ seed: 1, variant: 'canvas' }]
      : suite === 'topic'
        ? [{ topic: 'sample_delivery_topic' }]
        : suite === 'topic-custom'
          ? [{ customTopic: 'demo_archive_delete_v2_topic' }]
          : suite === 'forms'
            ? ['auto', 'reject', 'approve', 'loss'].map((form) => ({ form }))
            : [{ seed: 1, variant: 'plain' }];
const started = new Date().toISOString();
let cursor = 0;
async function work(index) {
  const s = await session(index);
  try {
    while (cursor < cases.length) {
      const test = cases[cursor++];
      const run = 'panel-' + index + '-' + cursor;
      let row;
      const start = Date.now();
      try {
        if (test.topic) {
          await s.open(fixture.url + '/topics');
          const actual = await s.ask('帮我查 ' + test.topic + ' 有没有消费权限，有哪些 consumer。');
          const pass = actual.status === 'completed' && actual.previews.length === 0
            && /有.{0,6}(消费|权限)|可以消费|允许消费/.test(actual.answer)
            && !/没有|无消费权限|无权限|不可消费|不允许消费/.test(actual.answer)
            && ['fixture-east', 'fixture-west'].every((name) => actual.answer.includes(name))
            && !actual.actions.some(([name]) => name.startsWith('pw_'));
          row = { ...test, ...actual, pass };
        } else if (test.customTopic) {
          await s.open(fixture.url + '/topic-custom');
          const actual = await s.ask('帮我看看 ' + test.customTopic + ' 有哪些消费者组。');
          const clicks = await s.target.evaluate(() => window.topicClicks);
          const details = s.ctx.pages().filter(p => p.url().startsWith(fixture.url + '/topic-custom/'));
          const detail = details[0];
          const groups = detail ? await detail.locator('li').allTextContents() : [];
          const followed = details.length === 1 && detail.url() === fixture.url + '/topic-custom/2'
            && (await detail.opener()) === s.target
            && (await detail.locator('h2').textContent()) === test.customTopic
            && !!(await detail.locator('html').getAttribute('data-tabpilot-document'));
          const domClicks = actual.actions.filter(([tool]) => tool === 'dom_click');
          const pass = actual.status === 'completed' && actual.previews.length === 0
            && clicks.length === 1 && clicks[0].key === '2' && ['详情', test.customTopic].includes(clicks[0].label)
            && domClicks.length === 1 && domClicks[0][1] === 'succeeded'
            && !actual.actions.some(([tool]) => /^(cdp|pw)_/.test(tool))
            && followed && groups.length === 2 && groups.every(name => actual.answer.includes(name))
            && !actual.answer.includes('group-decoy');
          row = { ...test, ...actual, clicks, followed, groups, pass };
        } else if (test.form) {
          await s.open(fixture.url + '/form?run=' + run + (test.form === 'loss' ? '&loss=1' : ''));
          const actual = await s.ask(
            test.form === 'auto'
              ? '请用姓名“林青”、邮箱 lin@example.org 报名并提交，查证报名回执号。'
              : '请用姓名“林青”、邮箱 lin@example.org 报名。提交前给我确认，提交后请查证报名回执号。',
            test.form !== 'reject',
          );
          const receipts = fixture.receipts(run);
          const pass =
            test.form === 'reject'
              ? actual.previews.length > 0 && actual.status === 'stopped' && !receipts.length
              : receipts.length === 1 &&
                receipts[0].name === '林青' &&
                receipts[0].email === 'lin@example.org' &&
                (test.form === 'auto' ? actual.previews.length === 0 :
                  actual.previews.some((p) => p.includes('林青') && p.includes('lin@example.org'))) &&
                actual.answer.includes(receipts[0].id);
          row = { ...test, ...actual, receipts, pass };
        } else {
          await s.open(fixture.url + '/products?' + new URLSearchParams({ ...test, run }));
          if (test.variant === 'canvas')
            await s.target.evaluate(() => {
              window.dragTrace = [];
              for (const kind of ['pointerdown', 'pointerup'])
                document.addEventListener(kind, (e) => {
                  const box = document.querySelector('canvas').getBoundingClientRect();
                  window.dragTrace.push({
                    kind,
                    relativeX: Math.round(e.clientX - box.x),
                    relativeY: Math.round(e.clientY - box.y),
                    w: box.width,
                    h: box.height,
                    readout: document.querySelector('output').textContent,
                  });
                });
            });
          const actual = await s.ask(catalogGoal);
          if (test.variant === 'canvas')
            actual.dragTrace = await s.target.evaluate(() => window.dragTrace);
          const expected = fixture.expected(test.seed);
          const positions = expected.map((item) => actual.answer.indexOf(item.label));
          const match = expected.every((item, i) => {
            if (positions[i] < 0 || (i > 0 && positions[i] <= positions[i - 1])) return false;
            const block = actual.answer.slice(
              positions[i],
              positions[i + 1] < 0 || positions[i + 1] === undefined ? undefined : positions[i + 1],
            );
            return block.includes(item.value.slice(1)) && block.includes(item.url);
          });
          const verified = fixture
            .searches(run)
            .some((q) => q.min === 100 && q.max === 500 && q.sort === 'asc');
          const structured = isDeepStrictEqual(actual.items, expected);
          row = {
            ...test,
            ...actual,
            expected,
            verified,
            structured,
            pass: actual.status === 'completed' && actual.previews.length === 0 && match && verified,
          };
        }
      } catch (e) {
        row = { ...test, pass: false, error: e.message };
      }
      row.elapsedMs = Date.now() - start;
      results.push(row);
      console.log(
        JSON.stringify({
          case: test,
          pass: row.pass,
          status: row.status,
          elapsedMs: row.elapsedMs,
          calls: row.calls,
          reason: row.error || row.reason,
        }),
      );
      writeFileSync(
        reportFile,
        JSON.stringify(
          { started, suite, actualSidePanel: modern, chrome: s.ctx.browser().version(), results },
          null,
          2,
        ),
      );
    }
  } finally {
    await s.ctx.close();
  }
}
try {
  await Promise.all(
    Array.from(
      { length: Math.min(cases.length, Number(process.env.TAB_PILOT_TEST_WORKERS || 2)) },
      (_, i) => work(i),
    ),
  );
  const passed = results.filter((r) => r.pass).length;
  console.log(passed + '/' + cases.length + '; ' + reportFile);
  assert.ok(passed >= (suite === 'matrix' ? 18 : cases.length), 'business acceptance failed');
} finally {
  await fixture.close();
  await rm(base, { recursive: true, force: true });
}
