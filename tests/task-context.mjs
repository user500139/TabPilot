// Opt-in. Uses the configured model (potentially billable) and an isolated profile.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const base = await mkdtemp(path.join(tmpdir(), 'tabpilot-context-'));
const ext = path.join(base, 'extension');
const profile = path.join(base, 'profile');
const products = ['青釉杯', '木纹笔筒', '玻璃茶壶', '藤编茶垫'].map(label => ({
  label, path: '/' + randomUUID().slice(0, 8), code: randomUUID().slice(0, 6).toUpperCase(),
}));
const visited = [];
const site = createServer((req, res) => {
  const [, section] = req.url.split('/');
  const product = products.find(p => p.path === '/' + section);
  const list = products.map(p => '<li><a href="' + p.path + '">' + p.label + '</a></li>').join('');
  const inStock = product && req.url === product.path + '/stock';
  if (inStock) visited.push(product.label);
  const body = product
    ? '<a href="/">商品分组详情</a><h1>' + product.label + '</h1><a href="' + product.path +
      '">基本资料</a> <a href="' + product.path + '/stock">库存信息</a><p>' +
      (inStock ? '仓位编号 ' + product.code : '上架日期 2026-01-01') + '</p>'
    : '<h1>商品列表</h1><ol>' + list + '</ol>';
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><title>商品管理</title>' + body);
});
let browser;
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + site.address().port;
  await cp(path.resolve('.output/chrome-mv3'), ext, { recursive: true });
  const file = path.join(ext, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(file, JSON.stringify(manifest));
  await promisify(execFile)(process.execPath, ['scripts/install-host.mjs', '--manifest-dir', path.join(profile, 'NativeMessagingHosts')]);
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.TABPILOT_CFT_EXECUTABLE || chromium.executablePath(),
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  const target = browser.pages()[0] ?? await browser.newPage();
  await target.goto(origin);
  const panel = await browser.newPage();
  await panel.goto('chrome-extension://loleaijdngmfpnaidlhlahnlajbepomf/sidepanel.html');
  await target.bringToFront();
  await panel.waitForFunction(value => document.querySelector('.target span:nth-child(2)')?.textContent === value, origin);
  await panel.getByLabel('任务目标').fill('帮我查这页前三件商品的仓位编号，在商品详情里的库存信息。每件一行，按原顺序列出名称和编号。');
  await target.bringToFront();
  await panel.getByRole('button', { name: '发送', exact: true }).evaluate(b => b.click());
  await panel.locator('.message.user').waitFor();
  await panel.locator('.live').waitFor({ state: 'detached', timeout: 315000 });
  const state = await panel.evaluate(async () => {
    const db = await new Promise(resolve => {
      const req = indexedDB.open('tab-pilot-history');
      req.onsuccess = () => resolve(req.result);
    });
    const all = store => new Promise(resolve => {
      const req = db.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
    });
    const [[task], actions, calls, messages] = await Promise.all(['tasks','actions','modelCalls','messages'].map(all));
    db.close();
    return {
      status: task.status, detail: task.detail, calls: calls.length, model: calls.at(-1)?.model,
      steps: actions.sort((a,b) => a.createdAt - b.createdAt).map(a => a.result?.target?.label || a.tool),
      answer: messages.find(m => m.role === 'assistant')?.text,
    };
  });
  console.log(browser.browser()?.version(), manifest.version, state, visited);
  assert.equal(state.status, 'completed');
  assert.deepEqual(new Set(visited), new Set(products.slice(0, 3).map(p => p.label)));
  const lines = state.answer.split('\n');
  let previous = -1;
  for (const { label, code } of products.slice(0, 3)) {
    const match = lines.findIndex(line => line.includes(label) && line.includes(code));
    assert.ok(match > previous, 'missing or unordered result for ' + label);
    previous = match;
  }
  assert.ok(!state.answer.includes(products[3].label));
} finally {
  await browser?.close();
  site.close();
  await rm(base, { recursive: true, force: true });
}
