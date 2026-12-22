// Exercise the shipped background, side panel, Pi JSONL and browser adapter.
// Only the temporary extension's native port is replaced. No account or key needed.
import { readRecords } from './pi-records.mjs';
import { piBridge } from './pi-bridge.mjs';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSessionEntries } from '@earendil-works/pi-coding-agent';
import { chromium } from 'playwright';

function installFixture(endpoint) {
  const fixture = globalThis.fixture = { queue: [], requests: [], errors: [], held: null };
  // Decode only the image actually handed to the mock model. Don't record
  // image bytes, pixel values or a copy of the model request.
  async function checkScreenshot(result, raw, expectReadOnly) {
    if (result?.toolName !== 'cdp_screenshot') throw Error('Missing current screenshot result');
    const images = result.content.filter(part => part.type === 'image');
    const url = 'data:' + images[0]?.mimeType + ';base64,' + images[0]?.data;
    if (images.length !== 1 || !url?.startsWith('data:image/')) throw Error('Missing screenshot');
    const data = JSON.parse(result.content[0].text).data;
    if (expectReadOnly && (!data.readOnly || data.snapshot)) throw Error('Dynamic frame gave coordinates');
    const bytes = Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes]));
    try {
      const ctx = new OffscreenCanvas(1, 1).getContext('2d');
      ctx.drawImage(bitmap, bitmap.width >> 1, bitmap.height >> 1, 1, 1, 0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      const matches = raw ? r > 220 && g < 30 && b > 220 : [r, g, b].every(v => Math.abs(v - 41) < 10);
      if (!matches) throw Error('Unexpected screenshot masking');
    } finally { bitmap.close(); }
  }
  chrome.runtime.connectNative = () => {
    let receive;
    return {
      onMessage: { addListener(fn) { receive = fn; } },
      onDisconnect: { addListener() {} },
      async postMessage({ id, method, params }) {
        const respond = (result) => queueMicrotask(() => receive({ id, ok: true, result }));
        if (method === 'config.status') return respond({ model: 'mock', keySource: 'keychain' });
        try {
          const result = await fetch(endpoint,{method:'POST',body:JSON.stringify({method,params})}).then(r=>r.json());
          if (method === 'pi.steer') fixture.held?.();
          if (result.error) throw Error(result.error);
          respond(result.result);
        } catch (error) {
          fixture.errors.push(error.message);
          receive({ id, ok: false, error: { message: error.message } });
        }
      },
    };
  };
  fixture.sample = async ({ messages, tools }) => {
    try {
          const input = messages.filter(m=>m.role!=='system').map(m => typeof m.content === 'string'
            ? m.content : m.content.map(p=>p.text).join('')).join('\n');
          const imageIds = messages.filter(m => m.role === 'toolResult' && m.content.some(p => p.type === 'image'))
            .map(m => m.toolCallId);
          fixture.requests.push({ tools, input, imageIds });
          const command = fixture.queue.shift();
          if (!command) throw Error('Unexpected request #' + fixture.requests.length);
          const { tool, click, scrollArea, answer, hold, expectText, expectRaw, expectReadOnly, ...args } = command;
          if (expectText && !input.includes(expectText)) throw Error('Missing context: ' + expectText);
          // Prior tool results remain in the transcript, including their images and handles.
          const current = messages.slice(messages.findLastIndex(m => m.role === 'user') + 1)
            .findLast(m => m.role === 'toolResult');
          if (expectRaw !== undefined) await checkScreenshot(current, expectRaw, expectReadOnly);
          const name = tool ?? (click ? 'dom_click' : undefined);
          if (name && !tools.includes(name)) throw Error('Unavailable tool ' + name);
          const page = (click || scrollArea) && JSON.parse(current.content[0].text).page;
          if (click) {
            const control = page.controls.find(c => c.label === click);
            if (!control) throw Error('Missing control ' + click);
            Object.assign(args, { ref: control.ref, waitForText: [], confirmBeforeAction: false });
          }
          if (scrollArea) {
            const area = page.scrollAreas.find(a => a.label === scrollArea);
            if (!area?.target) throw Error('Missing live scroll target ' + scrollArea);
            args.target = area.target;
          }
          if (hold) await new Promise(resolve=>{fixture.held=()=>{fixture.held=null;resolve()};});
          return answer ? {text:answer} : {name,args};
    } catch (error) { fixture.errors.push(error.message); throw error; }
  };
}

const site = createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>测试邮箱</title><p>页面标记 XP-391</p>
    <div data-private style="position:fixed;inset:40%;background:magenta"></div>
    <nav><button type="button" id="sent">已发送</button></nav>
    <form><label>收件人<input value="fixture@example.invalid"></label>
      <button type="submit">发送</button></form><output></output>
    <script>
      window.counts = { send: 0, lookup: 0 };
      document.querySelector('form').onsubmit = event => {
        event.preventDefault();
        counts.send++;
        document.querySelector('output').textContent = '正在同步';
      };
      document.getElementById('sent').onclick = () => {
        counts.lookup++;
        document.querySelector('output').textContent = counts.send
          ? '发件记录 AB-192 · fixture@example.invalid · 取消订阅' : '无记录';
      };
    </script>`);
});
const temp = await mkdtemp(path.join(tmpdir(), 'tabpilot-chat-'));
const ext = path.join(temp, 'extension');
let context, panel, worker;
const bridge = await piBridge(temp, ({messages,tools}) => worker.evaluate(
  request=>fixture.sample(request), { messages, tools:tools.map(t=>t.name) }));
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + site.address().port;
  await cp(path.resolve('.output/chrome-mv3'), ext, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(ext, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
  const entry = path.join(ext, manifest.background.service_worker);
  await writeFile(entry, '(' + installFixture.toString() + ')(' + JSON.stringify(bridge.url) + ');\n' + await readFile(entry, 'utf8'));
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
    executablePath: process.env.TABPILOT_CFT_EXECUTABLE || chromium.executablePath(),
    channel: 'chromium', headless: true, viewport: { width: 900, height: 740 },
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  context.setDefaultTimeout(9000);
  const page = context.pages()[0] ?? await context.newPage();
  const neighbor = await context.newPage();
  await page.goto(url);
  await neighbor.goto(url + '/other');
  worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  panel = await context.newPage();
  await panel.goto(new URL('/sidepanel.html', worker.url()).href);
  const send = async (input, queue, label = '发送') => {
    await worker.evaluate(commands => fixture.queue.push(...commands), queue);
    await panel.getByLabel('任务目标').fill(input);
    await page.bringToFront();
    await panel.getByRole('button', { name: label, exact: true }).evaluate(b => b.click());
    await panel.locator('.message.user').filter({ hasText: input }).last().waitFor();
  };
  const waitHeld = async () => {
    for (let check = 0; check < 100; check++) {
      if (await worker.evaluate(() => !!fixture.held)) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('missing held model request');
  };
  const expectReply = async (text) => {
    await panel.locator('.message.assistant').filter({ hasText: text }).last().waitFor();
    await panel.locator('.live').waitFor({ state: 'detached' });
    assert.deepEqual(await worker.evaluate(() => [fixture.errors, fixture.queue]), [[], []]);
  };
  const records = () => readRecords(bridge.sessionDir);
  await send('闲聊一下', [{ answer: '当然可以。' }]);
  await expectReply('当然可以。');
  await send('写封信', [{ expectText: '当然可以。', answer: '主题是什么？' }]);
  await expectReply('主题是什么？');
  assert.equal(await page.locator('html').getAttribute('data-tabpilot-document'), null);
  assert.ok((await records()).runs.every(run => run.tabId === undefined));
  assert.ok(await worker.evaluate(() => fixture.requests.every(r => !r.input.includes('XP-391'))));
  assert.equal(await worker.evaluate(() => fixture.requests[0].input.split('闲聊一下').length), 2);
  console.log('PASS chat and clarification without reading or reserving the page');

  const observe = { tool: 'dom_observe' };
  const submit = { click: '发送', externalEffect: true };
  const lookup = { click: '已发送', externalEffect: false };
  await send('取消订阅，请发出', [
    { ...observe, hold: true }, submit,
    { answer: '已点击发送，还未查到结果。', expectText: '正在同步' },
  ]);
  await waitHeld();
  await neighbor.bringToFront();
  await worker.evaluate(() => fixture.held());
  await panel.locator('.approval pre').waitFor();
  assert.deepEqual(await page.evaluate(() => counts), { send: 0, lookup: 0 });
  await panel.getByRole('button', { name: '确认执行' }).evaluate(b => b.click());
  await expectReply('已点击发送，还未查到结果。');
  assert.equal(await neighbor.locator('html').getAttribute('data-tabpilot-document'), null);
  assert.deepEqual(await page.evaluate(() => counts), { send: 1, lookup: 0 });
  const { runs, actions } = await records();
  const original = actions.find(a => a.submissionKey);
  assert.ok(original);
  assert.equal(runs.filter(run => run.tabId !== undefined).length, 1);
  console.log('PASS delayed binding to original tab and standalone uncertain reply');

  await send('你去查一下', [
    { ...observe, expectText: '已点击发送，还未查到结果。' }, lookup,
    { tool: 'record_outcome', actionId: 'A1', outcome: 'confirmed', expectText: 'AB-192' },
    { answer: '已核对发送记录 AB-192。' },
  ]);
  await expectReply('已核对发送记录 AB-192。');
  const { actions: after, messages } = await records();
  const assessed = after.find(a => a.callId === original.callId);
  assert.equal(assessed.assessment.outcome, 'confirmed');
  assert.notEqual(assessed.assessment.runId, original.runId);
  assert.equal(after.filter(a => a.submissionKey).length, 1);
  assert.equal(after.find(a => a.callId === assessed.assessment.observedBy).tool, 'dom_click');
  assert.deepEqual(messages.sort((a,b) => a.seq - b.seq).map(m => m.role), Array(4).fill(['user','assistant']).flat());
  assert.equal(await panel.locator('.message.assistant').count(), 4);
  console.log('PASS cross-turn lookup with non-link folder, no raw receipt appended');

  await send('再次检查一下', [observe, submit]);
  await panel.locator('.approval pre').waitFor();
  assert.match(await panel.locator('.approval pre').textContent(), /重复/);
  await panel.getByRole('button', {name: '拒绝'}).evaluate(b => b.click());
  await panel.locator('.live').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => counts), { send: 1, lookup: 1 });
  console.log('PASS duplicate dispatch requires confirmation');

  await send('再看看菜单', [observe, { ...lookup, hold: true }]);
  await waitHeld();
  await send('先别点', [{ answer: '好的，已停下。', expectText: '先别点' }], '追加说明');
  await expectReply('好的，已停下。');
  assert.deepEqual(await page.evaluate(() => counts), { send: 1, lookup: 1 });
  console.log('PASS steering cancels a late action and survives panel reload');
  await panel.reload();
  await panel.getByText('好的，已停下。', { exact: true }).waitFor();
  assert.equal(await panel.locator('.message.assistant').count(), 5);
  assert.deepEqual(await neighbor.evaluate(() => counts), { send: 0, lookup: 0 });
  const settings = panel.getByRole('button', { name: '模型设置' });
  const raw = panel.getByRole('checkbox', { name: '发送原始网页截图', disabled: false });
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get('rawScreenshots')), {});
  for (const [preference, mode] of [[undefined, '默认'], [true, '开启'], [false, '关闭'], [true, '重新开启']]) {
    await settings.click();
    if (preference !== undefined) {
      await raw.setChecked(preference);
      await panel.waitForFunction(async value =>
        (await chrome.storage.local.get('rawScreenshots')).rawScreenshots === value, preference);
      await panel.reload();
      await settings.click();
    }
    await raw.waitFor();
    assert.equal(await raw.isChecked(), preference === true);
    await panel.getByRole('button', { name: '返回对话' }).click();
    await panel.locator('.target').getByText(preference === true ? '截图不遮挡' : '截图遮罩已开').waitFor();
    const answer = mode + '模式已验证。';
    await send('核对截图 ' + mode, [{ tool: 'cdp_screenshot' }, { answer, expectRaw: preference === true }]);
    await expectReply(answer);
    if (preference === false) assert.equal(await worker.evaluate(() => fixture.requests.at(-1).imageIds.length), 2);
  }
  // The body is visible to a human but outside the current DOM text walker.
  // An unrelated update in the document head must not block the image.
  await page.evaluate(() => {
    const host = document.querySelector('[data-private]');
    host.style.background = 'transparent';
    host.attachShadow({ mode: 'open' }).innerHTML =
      '<div style="height:100%;background:magenta">邀请正文 · 模拟时间</div>';
    window.tick = setInterval(() => document.head.dataset.tick = String(performance.now()), 8);
  });
  await send('请读取动态网页中的邀请正文', [
    observe, { tool: 'cdp_screenshot' }, { answer: '动态页面截图已收到。', expectRaw: true, expectReadOnly: true },
  ]);
  await expectReply('动态页面截图已收到。');
  await page.evaluate(() => clearInterval(window.tick));
  console.log('PASS read-only image from dynamic page with a Shadow DOM mail body');
  assert.equal(await worker.evaluate(() => fixture.requests.at(-1).imageIds.length), 5);
  console.log('PASS screenshot history and current frame masking across preference changes');

  await panel.getByRole('button', { name: '新对话' }).click();
  await page.evaluate(() => {
    document.body.innerHTML = `<main aria-label="鉴权" style="height:240px;overflow:auto">
      <div style="height:260px">组件配置</div><div style="height:220px">SSO 已启用</div>
      <div style="height:80px">短信鉴权已启用</div></main>`;
  });
  const scroll = { tool: 'dom_scroll', axis: 'y', scrollArea: '鉴权', delta: 160, waitForText: [] };
  await send('查一下是否有 SSO', [observe, scroll, { answer: '有 SSO。', expectText: 'SSO 已启用' }]);
  await expectReply('有 SSO。');
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 160);
  await send('只有 SSO 吗？', [observe, scroll, { answer: '还有短信鉴权。', expectText: '短信鉴权已启用' }]);
  await expectReply('还有短信鉴权。');
  const [before, resume, fresh, bottom] = await worker.evaluate(() => fixture.requests.slice(-4));
  const lastPage = request => JSON.parse(request.input.split('\n')
    .findLast(line => line.startsWith('{') && line.includes('"page":')));
  const area = request => lastPage(request).page.scrollAreas.find(a => a.label === '鉴权');
  assert.ok(resume.tools.includes('dom_observe'));
  assert.ok(!resume.tools.includes('dom_scroll'));
  assert.ok(fresh.tools.includes('dom_scroll'));
  assert.ok(!fresh.tools.includes('cdp_click'));
  assert.deepEqual([area(resume).top, area(resume).max], [160, 320]);
  assert.match(area(resume).target, /^s-[0-9a-f]{24}$/);
  assert.deepEqual(lastPage(resume), lastPage(before));
  assert.doesNotMatch(resume.input, /短信鉴权/);
  assert.notEqual(area(before).target, area(fresh).target);
  assert.equal(lastPage(bottom).data.action.target, area(fresh).target);
  assert.equal(lastPage(bottom).data.action.atBottom, true);
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 320);
  await send('刚才还看到了哪种鉴权？', [{ answer: '短信鉴权也已启用。', expectText: '短信鉴权已启用' }]);
  await expectReply('短信鉴权也已启用。');
  const scrollAudit = await records();
  const recall = scrollAudit.runs.find(r => r.input === '刚才还看到了哪种鉴权？');
  assert.equal(recall.tabId, undefined);
  assert.ok(!scrollAudit.actions.some(a => a.runId === recall.id));
  console.log('PASS cross-turn scroll discovery, fresh area target, bottom evidence and history-only recall');

  await panel.getByRole('button', { name: '新对话' }).click();
  await page.evaluate(() => {
    document.body.innerHTML = `<form><input aria-label="订单密钥" value="ord-A">
      <input type="password" value="password-never-send">
      <input aria-label="Access Token" value="token-never-send">
      <input readonly placeholder="选择状态"><button>查询</button></form>
      <div aria-label="订单列表" style="width:285px;overflow:auto">
        <table style="width:900px;table-layout:fixed">
          <tr><th>订单密钥</th><th>数量</th><th>明细</th></tr>
          <tr><td rowspan="3">ord-A</td><td>1</td><td>物料甲</td></tr>
          <tr><td>2</td><td>物料乙</td></tr><tr><td>3</td><td>物料丙</td></tr>
          <tr><td rowspan="2">ord-B</td><td>1</td><td>物料丁</td></tr><tr><td>2</td><td>物料戊</td></tr>
        </table>
      </div>`;
    document.querySelector('form').onsubmit = e => e.preventDefault();
  });
  await send('找出明细超过两行的订单', [
    observe, { click: '选择状态', externalEffect: false, expectText: '物料丙' },
    { click: '查询', externalEffect: false }, { tool: 'dom_scroll', axis: 'x', delta: 1200, scrollArea: '订单列表', waitForText: [] },
    { answer: 'ord-A 有三行。', expectText: 'ord-A' },
  ]);
  await expectReply('ord-A 有三行。');
  const [orderRead, , , orderMoved] = await worker.evaluate(() => fixture.requests.slice(-4));
  const orderTable = lastPage(orderRead).page.tables[0];
  assert.deepEqual(orderTable.columns, ['订单密钥', '数量', '明细']);
  assert.deepEqual(orderTable.rows.filter(row => row.cells[0] === 'ord-A').map(row => row.cells[2]),
    ['物料甲', '物料乙', '物料丙']);
  assert.doesNotMatch(orderMoved.input, /never-send/);
  const moved = lastPage(orderMoved);
  assert.equal(moved.data.action.axis, 'x');
  assert.equal(moved.data.action.atRight, true);
  assert.equal(moved.progress.outcome, 'progress');
  assert.deepEqual(moved.page.tables[0].rows, orderTable.rows);
  console.log('PASS structured order rows, unblocked form with masked credentials and horizontal progress in Pi input');

  await panel.getByRole('button', { name: '新对话' }).click();
  await page.evaluate(() => {
    document.body.innerHTML = '<input type=file aria-label="选择文档"><output></output>';
    document.querySelector('input').onchange = () => { document.querySelector('output').textContent = '文件已选择'; };
  });
  await send('上传我选择的附件', [
    observe, { tool:'dom_upload', click:'选择文档', externalEffect:true },
    { answer:'网页已接收选择的文件。', expectText:'文件已选择' },
  ]);
  const chooser = panel.locator('.approval input[type=file]');
  await chooser.waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('input').files.length), 0);
  await chooser.setInputFiles({name:'local-only-example.txt',mimeType:'text/plain',buffer:Buffer.from('local-bytes-71942')});
  await panel.getByRole('button',{name:'确认执行'}).click();
  await expectReply('网页已接收选择的文件。');
  assert.equal(await page.evaluate(() => document.querySelector('input').files[0].text()),'local-bytes-71942');
  const uploadAudit = await records();
  const uploadRun = uploadAudit.runs.find(r => r.input === '上传我选择的附件');
  const uploadLog = await readFile(path.join(bridge.sessionDir,uploadRun.conversationId+'.jsonl'),'utf8');
  for (const text of ['local-only-example.txt','local-bytes-71942',Buffer.from('local-bytes-71942').toString('base64')])
    assert.ok(!uploadLog.includes(text));
  console.log('PASS user-chosen attachment delivered outside Pi arguments and history with mandatory approval');

  await settings.click();
  const review = panel.getByLabel('网页操作后用模型复核答复');
  await panel.getByText('识别到发送、提交、删除等操作时，必须先在侧栏确认。').waitFor();
  await review.check();
  await panel.getByRole('button', { name: '返回对话' }).click();
  await panel.getByRole('button', { name: '新对话' }).click();
  await page.reload();
  await send('确认后发信，查一下记录', [
    observe, submit, { ...lookup, expectText: '正在同步' },
    { tool: 'record_outcome', actionId: 'A1', outcome: 'confirmed', expectText: 'AB-192' },
    { answer: '已经送达。' }, { answer: '有发送记录，无法确认送达。', expectText: '已经送达。' },
  ]);
  await panel.locator('.approval pre').waitFor();
  assert.match(await panel.locator('.approval pre').textContent(), /fixture@example.invalid/);
  assert.deepEqual(await page.evaluate(() => counts), { send: 0, lookup: 0 });
  await panel.getByRole('button', { name: '确认执行' }).evaluate(b => b.click());
  await expectReply('有发送记录，无法确认送达。');
  assert.equal(await panel.locator('.message.assistant').count(), 1);
  assert.deepEqual(await page.evaluate(() => counts), { send: 1, lookup: 1 });
  assert.deepEqual(await worker.evaluate(() => fixture.requests.at(-1).tools), []);
  assert.ok(await worker.evaluate(() => fixture.requests.every(r => !r.tools.includes('finish_submission'))));
  console.log('PASS preference controls, same-run lookup after approval and tool-free answer review');

  await panel.getByRole('button', { name: '新对话' }).click();
  const fixtureSecret = crypto.randomUUID().replaceAll('-', '');
  const detail = url + '/item/' + crypto.randomUUID();
  await page.evaluate(({ fixtureSecret, detail }) => {
    document.body.innerHTML = `<div>SSO鉴权: 启用</div><div><label>SSO SECRET:</label>
      <span>${fixtureSecret}</span></div><a href="${detail}">查看产品</a>`;
  }, { fixtureSecret, detail });
  await send('看一下配置', [
    observe, { answer: '已查看', expectText: 'SSO鉴权' }, { answer: '配置已核对。', expectText: detail },
  ]);
  await expectReply('配置已核对。');
  // No link or hint in the new document. Only the previous observation contains the target.
  await page.goto(url + '/other');
  await send('打开上次的产品详情', [
    { ...observe, expectText: detail },
    { tool: 'dom_navigate', url: detail, waitForText: [] },
    { answer: '已打开' }, { answer: '详情已打开。', expectText: 'SSO鉴权' },
  ]);
  await expectReply('详情已打开。');
  assert.equal(page.url(), detail);
  const audit = await records();
  const current = audit.runs.find(r => r.input === '打开上次的产品详情');
  assert.deepEqual(audit.actions.filter(a => a.runId === current.id).map(a => [a.tool, a.status]),
    [['dom_observe', 'succeeded'], ['dom_navigate', 'succeeded']]);
  assert.ok(await worker.evaluate(s => fixture.requests.every(r => !r.input.includes(s)), fixtureSecret));
  for (const file of await readdir(bridge.sessionDir)) {
    if (file.endsWith('.jsonl'))
      assert.ok(!(await readFile(path.join(bridge.sessionDir, file), 'utf8')).includes(fixtureSecret));
  }
  console.log('PASS masked DOM, model, review and journal, direct verified link across turns');
  await panel.getByRole('button', { name: '新对话' }).click();
  const draft = 'draft-' + crypto.randomUUID();
  await page.evaluate(draft => {
    document.body.innerHTML = `
      <label>甲<input type="checkbox" checked></label>
      <label>乙<input type="radio"></label>
      <button role="switch" aria-checked="false">丙</button>
      <button aria-pressed="mixed">丁</button>
      <select aria-label="范围">${'<option>其他</option>'.repeat(45)}<option value="internal-value" selected>当前站点</option></select>
      <input aria-label="备注">`;
    document.querySelector('[aria-label="备注"]').value = draft;
  }, draft);
  await send('先看一下这几个开关', [
    observe, { tool: 'cdp_screenshot' },
    { answer: '已读取。', expectText: '"checked":true' }, { answer: '看过了。', expectText: '"checked":false' },
  ]);
  await expectReply('看过了。');
  await page.evaluate(() => { document.body.textContent = '已离开原页面'; });
  await send('刚才甲乙丙都是开着的吗？', [{ answer: '只有甲开启。' }]);
  await expectReply('只有甲开启。');
  const [live, reviewInput, followUp] = await worker.evaluate(() => fixture.requests.slice(-3));
  const result = lastPage(live);
  const { controls, truncated } = result.page;
  assert.deepEqual(controls.slice(0, 3).map(c => [c.role, c.checked]),
    [['checkbox', true], ['radio', false], ['switch', false]]);
  assert.equal(controls[3].pressed, 'mixed');
  assert.deepEqual(controls[4].options.filter(o => o.selected),
    [{ label: '当前站点', value: 'internal-value', selected: true }]);
  assert.equal(controls[5].value, draft);
  assert.match(controls[5].ref, /^r-[0-9a-f]{24}$/);
  assert.equal(truncated, true);
  assert.equal(live.imageIds.length, 1);
  for (const request of [reviewInput, followUp]) {
    assert.deepEqual(lastPage(request), result);
    assert.deepEqual(request.imageIds, live.imageIds);
  }
  const stateAudit = await records();
  const followRun = stateAudit.runs.find(r => r.input === '刚才甲乙丙都是开着的吗？');
  assert.ok(followRun);
  assert.ok(!stateAudit.actions.some(a => a.runId === followRun.id));
  const journal = await readFile(path.join(bridge.sessionDir, followRun.conversationId + '.jsonl'), 'utf8');
  const saved = parseSessionEntries(journal).filter(e => e.type === 'message' && e.message.role === 'toolResult')
    .map(e => e.message);
  assert.deepEqual(JSON.parse(saved.find(m => m.toolName === 'dom_observe').content[0].text), result);
  const shot = saved.find(m => m.toolCallId === live.imageIds[0]);
  assert.ok(shot.content.some(p => p.type === 'image' && p.data.length > 0));
  console.log('PASS native Pi history retains page state, form values, refs and screenshots for review and recall');
  // A pending card has no active driver RPC. Closing its target must still
  // terminate the turn, remove the card and unlock the composer.
  await panel.getByRole('button', { name: '新对话' }).click();
  await page.goto(url);
  await send('等待确认时关闭目标页', [observe, submit]);
  await panel.locator('.approval pre').waitFor();
  assert.deepEqual(await page.evaluate(() => counts), { send: 0, lookup: 0 });
  await page.close();
  await panel.locator('.approval').waitFor({ state: 'detached' });
  await panel.locator('.live').waitFor({ state: 'detached' });
  await panel.locator('.notice').filter({ hasText: '目标页已关闭' }).waitFor();
  assert.equal(await panel.getByLabel('任务目标').isEnabled(), true);
  assert.equal(await neighbor.locator('html').getAttribute('data-tabpilot-document'), null);
  console.log('PASS target closure during approval releases the idle panel without dispatch');
  console.log('Chrome ' + context.browser().version() + ' · Tab Pilot ' + manifest.version);
} catch (error) {
  console.error(await worker?.evaluate(() => ({ errors: fixture.errors, queue: fixture.queue })).catch(() => null));
  console.error(await panel?.locator('body').innerText().catch(() => null));
  throw error;
} finally {
  await context?.close();
  bridge.close();
  site.close();
  await rm(temp, { recursive: true, force: true });
}
