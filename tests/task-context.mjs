import { piRecords } from '../tests/pi-records.mjs';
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
      '">基本资料</a> <a href="' + product.path + '/stock">库存信息</a>' +
      (inStock ? '<div style="display:flex"><nav style="height:225px;overflow:auto;width:140px">目录<div style="height:780px"></div></nav>' +
        '<main aria-label="库存信息" style="height:225px;overflow-y:auto;width:460px"><section style="height:360px">在库详情</section>' +
        '<div>仓位编号 ' + product.code + '</div></main></div>' : '<p>上架日期 2026-01-01</p>')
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
  const latest = async () => {
    const { runs, actions, messages, calls } = await piRecords(panel);
    const task = runs.sort((a,b) => b.createdAt - a.createdAt)[0];
    const current = actions.filter(a => a.runId === task.id).sort((a,b) => a.sequence - b.sequence);
    return {
      status: task.status, detail: task.detail, calls: calls.filter(c => c.runId === task.id).length, model: calls.at(-1)?.model,
      scrolls: current.filter(a => a.tool === "dom_scroll").map(a => a.result?.scroll),
      steps: current.map(a => a.result?.target?.label || a.tool),
      answer: messages.find(m => m.runId === task.id && m.role === 'assistant')?.text,
    };
  };
  const state = await latest();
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
  assert.ok(state.scrolls.filter(item => item?.kind === 'element' && item.label === '库存信息' && item.moved > 0).length >= 3);
  assert.ok(state.scrolls.every(item => !item?.target), 'Do not persist live DOM handles');
  const question = '只看历史，不操作网页。上轮第一次滚动实际移动了多少像素？第一件的仓位编号是什么？';
  await panel.getByLabel('任务目标').fill(question);
  await target.bringToFront();
  await panel.getByRole('button', { name: '发送', exact: true }).evaluate(b => b.click());
  await panel.locator('.message.user').filter({hasText:question}).waitFor();
  await panel.locator('.live').waitFor({ state: 'detached', timeout: 315000 });
  const followUp = await latest();
  console.log('Follow-up', followUp);
  assert.equal(followUp.status, 'completed');
  assert.ok(followUp.answer.includes(String(state.scrolls[0].moved)) && followUp.answer.includes(products[0].code));
  assert.ok(followUp.steps.every(name => ['read_operations','search_history','read_history'].includes(name)));
} finally {
  await browser?.close();
  site.close();
  await rm(base, { recursive: true, force: true });
}
