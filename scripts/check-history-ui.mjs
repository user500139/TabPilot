// Requires a built extension/host, a configured model key and Playwright Chromium.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const base = await mkdtemp(path.join(tmpdir(), 'tab-pilot-history-ui-'));
const extension = path.join(base, 'extension'),
  profile = path.join(base, 'profile');
const products = ['青釉杯', '木纹笔筒', '玻璃茶壶'].map((label, index) => ({
  label,
  value: '¥' + (85 + 22 * index),
  pathname: '/detail/' + (index + 1) + '-' + randomUUID().slice(0, 6),
}));
const noteId = randomUUID().slice(0, 8);
const note = '采购备注 ' + noteId;
const reason = '周五前送不到';
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
  const selected = products.find((p) => p.pathname === req.url);
  const body =
    req.url === '/list'
      ? '<h1>按价格升序的候选商品</h1><ol>' +
        products
          .map((p) => '<li><a href="' + p.pathname + '">' + p.label + '</a> ' + p.value + '</li>')
          .join('') +
        '</ol>'
      : selected
        ? '<h1>商品详情</h1><p>' + selected.label + '</p>'
        : '<h1>测试站首页</h1>';
  res.end('<!doctype html><meta charset=utf-8><title>候选商品</title>' + body);
});
let browser, panel, target;
const proofs = [];
const report = path.resolve(
  'test-results/history-ui-' + new Date().toISOString().replaceAll(':', '-') + '.json',
);
await mkdir(path.dirname(report), { recursive: true });
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await cp(path.resolve('.output/chrome-mv3'), extension, { recursive: true });
  const manifestFile = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(manifestFile, JSON.stringify(manifest));
  await promisify(execFile)(process.execPath, [
    'scripts/install-host.mjs',
    '--manifest-dir',
    path.join(profile, 'NativeMessagingHosts'),
  ]);

  async function startChrome(pathname) {
    browser = await chromium.launchPersistentContext(profile, {
      executablePath: chromium.executablePath(),
      channel: 'chromium',
      headless: true,
      viewport: { width: 960, height: 760 },
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    target = browser.pages()[0] || (await browser.newPage());
    await target.goto(origin + pathname);
    panel = await browser.newPage();
    await panel.goto('chrome-extension://loleaijdngmfpnaidlhlahnlajbepomf/sidepanel.html');
    await target.bringToFront();
    await panel.waitForFunction(
      (value) => document.querySelector('.target span:nth-child(2)')?.textContent === value,
      origin,
    );
  }
  async function ask(goal) {
    await panel.getByLabel('任务目标').fill(goal);
    await target.bringToFront();
    await panel.getByRole('button', { name: '发送', exact: true }).evaluate((button) => button.click());
    await panel.waitForFunction(
      (input) =>
        Array.from(document.querySelectorAll('.user')).some((m) => m.textContent.includes(input)) ||
        document.querySelector('[role=alert]'),
      goal,
      { timeout: 15_000 },
    );
    await panel.waitForFunction(() => !document.querySelector('.live'), null, { timeout: 150_000 });
    assert.equal(
      await panel.locator('[role=alert]').count(),
      0,
      await panel
        .locator('[role=alert]')
        .allTextContents()
        .then((a) => a.join(' ')),
    );
    const state = await panel.evaluate(async (goal) => {
      const db = await new Promise((resolve) => {
        const r = indexedDB.open('tab-pilot-history');
        r.onsuccess = () => resolve(r.result);
      });
      const all = (store) =>
        new Promise((resolve) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => resolve(r.result);
        });
      try {
        const [tasks, actions, messages, modelCalls, segments] = await Promise.all(
          ['tasks', 'actions', 'messages', 'modelCalls', 'summaries'].map(all),
        );
        const task = tasks.find((t) => t.goal === goal);
        const taskActions = actions
          .filter((a) => a.taskId === task.id)
          .sort((a, b) => a.createdAt - b.createdAt);
        return {
          id: task.id,
          conversationId: task.conversationId,
          status: task.status,
          detail: task.detail,
          tools: taskActions.map((a) => a.tool),
          actions: taskActions.map((a) => ({ tool: a.tool, status: a.status, result: a.result })),
          answer: messages.find((m) => m.role === 'assistant' && m.taskId === task.id),
          source: messages.find((m) => m.role === 'user' && m.taskId === task.id)?.id,
          calls: modelCalls.filter((c) => c.taskId === task.id).length,
          segments: segments.filter((s) => s.conversationId === task.conversationId),
        };
      } finally {
        db.close();
      }
    }, goal);
    proofs.push(state);
    await writeFile(report, JSON.stringify({ steps: proofs }, null, 2));
    console.log(
      JSON.stringify({
        status: state.status,
        calls: state.calls,
        tools: state.tools,
        segments: state.segments.length,
        detail: state.detail,
      }),
    );
    assert.equal(state.status, 'completed', state.detail);
    assert.ok(state.calls > 0);
    return state;
  }

  await startChrome('/list');
  const first = await ask('按本页显示的顺序列出三个候选商品，每件都给出名称、标价和完整链接。');
  assert.ok(Array.isArray(first.answer.data), '缺少有序结构化结果');
  assert.deepEqual(
    first.answer.data.map((x) => x.url),
    products.map((p) => origin + p.pathname),
  );
  await browser.close();
  browser = undefined;
  await startChrome('/home');
  assert.equal(await panel.getByLabel('历史对话').inputValue(), first.conversationId);
  const second = await ask('打开刚才列出的第二件商品，告诉我页面上显示的商品名称。');
  assert.equal(second.conversationId, first.conversationId);
  assert.equal(target.url(), origin + products[1].pathname);
  const decision = await ask(
    '记住我的采购决定：排除供应商 A，因为' + reason + '；' + note + '。回复收到即可。',
  );

  // Seed only disposable background conversation volume. The real source message,
  // ordered list and subsequent questions all came through the panel and real model.
  await panel.evaluate(async (id) => {
    const db = await new Promise((resolve) => {
      const r = indexedDB.open('tab-pilot-history');
      r.onsuccess = () => resolve(r.result);
    });
    try {
      const tx = db.transaction(['messages', 'conversations'], 'readwrite'),
        chats = tx.objectStore('conversations');
      const r = chats.get(id);
      r.onsuccess = () => {
        const chat = r.result;
        for (let i = 0; i < 18; i++) {
          const role = i % 2 === 0 ? 'user' : 'assistant';
          tx.objectStore('messages').add({
            id: crypto.randomUUID(),
            conversationId: id,
            seq: ++chat.lastSeq,
            role,
            text: '库存日常复核第 ' + i + ' 条记录。' + '已核对仓库货架编号和上架日期。'.repeat(12),
            hasData: 0,
            createdAt: Date.now() + i,
          });
        }
        chats.put(chat);
      };
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, first.conversationId);
  const found = await ask(
    '按关键词“供应商 A”检索对话历史。列出命中的用户消息，给出每条原消息的完整 UUID 和文字摘录，供我打开原文。',
  );
  assert.equal(found.conversationId, first.conversationId);
  assert.ok(
    found.segments.some((s) =>
      s.facts.some((f) => f.sourceIds.includes(decision.source) && !f.text.startsWith('user 原话节选 ')),
    ),
    '模型摘要未包含原消息引用',
  );
  assert.ok(
    found.tools.includes('search_history') && found.answer.text.includes(decision.source),
    '未检索到目标原文编号',
  );
  const recalled = await ask(
    '请打开这条原消息的完整记录（' +
      decision.source +
      '），告诉我当时为什么排除 A，逐字引用原因和备注编号。',
  );
  assert.ok(recalled.tools.includes('read_history'), '缺少原文回查');
  assert.ok(
    recalled.answer.text.includes(reason) && recalled.answer.text.includes(noteId),
    '原因或备注编号不匹配',
  );
  assert.ok(second.answer.text.includes(products[1].label), second.answer.text);
  await writeFile(report, JSON.stringify({ passed: true, steps: proofs }, null, 2));
  console.log(
    JSON.stringify({
      restarted: true,
      openedSecond: true,
      retainedOrder: true,
      summaryWithCitations: true,
      recalledVerbatim: true,
      chrome: browser.browser().version(),
    }),
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await rm(base, { recursive: true, force: true });
}
