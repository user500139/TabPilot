// Run with: node extension/browser/chrome-check.mjs
// This fixture extension uses host access only for the disposable loopback test site.
import { piBridge } from '../../tests/pi-bridge.mjs';
import { asFixtureInput } from '../../tests/pi-provider.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildPageAdapter } from '../../tests/page-adapter.mjs';
import { startSite } from '../../tests/site.mjs';
import { checkScrollAreas } from '../../tests/scroll-areas.mjs';
import { checkDisplayPrivacy } from '../../tests/display-privacy.mjs';
import { checkCustomControls } from '../../tests/custom-controls.mjs';
import { checkActionRisk } from '../../tests/action-risk.mjs';
import { checkListScan } from '../../tests/list-scan.mjs';
import { checkScanCapacity } from '../../tests/scan-capacity.mjs';
import { checkPagerControls } from '../../tests/pager-controls.mjs';
import { checkReadingActions } from '../../tests/reading-actions.mjs';
import { checkBatchFill } from '../../tests/batch-fill.mjs';
import { checkStructuredTables } from '../../tests/structured-tables.mjs';
import { checkRenderedRows } from '../../tests/rendered-rows.mjs';
import { checkWholeTable } from '../../tests/whole-table.mjs';
import { checkTableActions } from '../../tests/table-actions.mjs';
import { checkScreenshotStability } from '../../tests/screenshot-stability.mjs';
import { checkNestedCapture } from '../../tests/nested-capture.mjs';
import { checkRichText } from '../../tests/rich-text.mjs';
import { checkInputActions } from '../../tests/input-actions.mjs';
import { checkNativeActions } from '../../tests/native-actions.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'tabpilot-chrome-check-'));
const ext = join(dir, 'extension');
const pageHtml = `<!doctype html><meta charset="utf-8"><title>Tab Pilot fixture</title>
<style>body{min-height:2200px}canvas{border:1px solid}#pwd{width:190px;height:32px;background:#fff;color:magenta}</style>
<form id="form"><label>草稿<input name="draft"></label>
<button id="submit" type="submit">报名</button></form>
<ul><li><a href="/alpha">样品 Alpha</a> · ￥128</li><li data-id="A"><button id="item">商品 A</button></li></ul>
<button id="filter" onclick="this.dataset.applied=1">筛选</button><input aria-label="数值" type="range" value="50"><button disabled id="loading">等我</button><canvas id="slider" width="200" height="50"></canvas>
<label>密码<input id="pwd" type="password" value="tabpilot-test-secret"></label>
<p id="mirror">tabpilot-test-secret</p><p style="margin-top:1600px">下方结果行</p>
<script>
document.body.dataset.submits='0';
document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.dataset.submits=String(+document.body.dataset.submits+1)};
slider.addEventListener('pointerdown', e=>{slider.setPointerCapture(e.pointerId)});
slider.addEventListener('pointerup', e=>{slider.dataset.position=Math.round(e.clientX-slider.getBoundingClientRect().left)});
</script>`;
const site = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(req.url === '/topic/detail' ? '<p>消费组 consumer-popup</p>' : pageHtml);
});
let context, catalog, worker;
const bridge = await piBridge(dir, request => worker.evaluate(
  params => globalThis.sample('fixture.sample', params), asFixtureInput(request)));
try {
  await mkdir(ext);
  await writeFile(
    join(dir, 'entry.ts'),
    `import * as api from ${JSON.stringify(join(here, 'index.ts'))};
     import { PiTurn } from ${JSON.stringify(join(here, '../agent/turn.ts'))};
     import { historyStore } from ${JSON.stringify(join(here, '../history/index.ts'))};
     const client = { async request(method,params) {
       const response = await fetch(${JSON.stringify(bridge.url)}, {method:'POST',body:JSON.stringify({method,params})}).then(r=>r.json());
       if(response.error) throw Error(response.error);
       return response.result;
     }};
     historyStore.connect(client);
     class Adapter extends PiTurn {
       constructor(task,binding,native,note) {
         globalThis.sample = native.request;
         super(task,binding,client,note);
       }
     }
     Object.assign(globalThis, { api, PiTurn: Adapter, historyStore });`,
  );
  await buildPageAdapter(join(dir, 'entry.ts'), ext);
  await writeFile(
    join(ext, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Tab Pilot adapter checks',
      version: '1.0',
      permissions: ['storage', 'debugger', 'scripting', 'tabs', 'webNavigation'],
      host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'],
      background: { service_worker: 'worker.js', type: 'module' },
    }),
  );
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + site.address().port + '/';
  context = await chromium.launchPersistentContext(join(dir, 'profile'), {
    executablePath: process.env.TABPILOT_CFT_EXECUTABLE,
    channel: 'chromium',
    headless: true,
    // Use the browser's own viewport. Playwright's device metrics override
    // competes with the extension's CDP screenshot session in Chromium 145.
    viewport: null,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  worker =
    context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  const p = context.pages()[0],
    other = await context.newPage();
  await Promise.all([p.goto(url), other.goto(url)]);
  await p.bringToFront();
  const binding = await worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url, active: true });
    return globalThis.api.bindTab(tab.id);
  }, url);
  // Neither the callable kernel nor its document state may be exposed in MAIN.
  assert.equal(await p.evaluate(() => '__tabPilotKernelV1' in globalThis || '__tabPilotBrowser' in globalThis), false);
  const invoke = (func, ...args) =>
    worker.evaluate(
      async ({ func, args }) => {
        try {
          if (['execute', 'prepareAction'].includes(func) && api.isWriteTool(args[1])) {
            const click = api.isActivationTool(args[1]);
            args[2] = { waitForText: [], ...(click && { externalEffect: false, confirmBeforeAction: false }), ...args[2] };
          }
          const data =
            func === 'execute'
              ? await api.executeAction(
                  args[0],
                  args[1],
                  args[2],
                  async () => {
                    throw Error('No bridge in this fixture');
                  },
                  args[3],
                  undefined,
                  args[4],
                  args[5],
                  args[6],
                )
              : await api[func](...args);
          return { data };
        } catch (e) {
          return { error: e.code || 'error', message: e.message };
        }
      },
      { func, args },
    );
  const ok = async (promise) => {
    const out = await promise;
    assert.ok(!out.error, JSON.stringify(out));
    return out.data;
  };
  const obs = () => ok(invoke('observe', binding));
  const prepare = (name, args) => ok(invoke('prepareAction', binding, name, args));
  const execute = (name, args, approval = null) => ok(invoke('execute', binding, name, args, approval));
  const rejected = async (promise, code) => assert.equal((await promise).error, code);
  await checkDisplayPrivacy({ p, binding, invoke, ok });
  await checkInputActions({ p, binding, invoke, ok, rejected });
  await checkNativeActions({ p, binding, invoke, ok, rejected });
  await checkReadingActions({ p, worker, invoke, ok, rejected });
  await checkBatchFill({ p, worker, invoke, ok });
  await checkStructuredTables({ p, binding, invoke, ok, rejected });
  await checkRenderedRows({ p, binding, invoke, ok });
  await checkWholeTable({ p, worker, invoke, ok });
  await checkScanCapacity({ p, worker, invoke, ok });
  await checkListScan({ p, worker, binding, invoke, ok });
  await checkPagerControls({ p, binding, invoke, ok });
  await checkScrollAreas({ p, binding, invoke, ok, rejected });
  await checkRichText({ p, worker, binding, invoke, ok });
  await checkCustomControls({ p, binding, invoke, ok, rejected });
  await checkActionRisk({ p, worker, binding, invoke, ok, rejected });
  await checkTableActions({ p, binding, invoke, ok, rejected });
  await checkScreenshotStability({ worker, page: p });
  await checkNestedCapture({ worker, page: p });
  const firstObservation = await obs();
  assert.deepEqual(firstObservation.rows, [{ label: '样品 Alpha', value: '￥128', url: url + 'alpha' }]);
  // Hash routes can identify different pages even though public URLs omit fragments.
  await p.evaluate(() => history.replaceState(null, '', '#detail'));
  const detailObservation = await obs();
  assert.equal(detailObservation.url, firstObservation.url);
  assert.equal(detailObservation.pageVisit, firstObservation.pageVisit + 1);
  await p.evaluate(() => document.body.dataset.observed = 'true');
  assert.equal((await obs()).pageVisit, detailObservation.pageVisit);
  await p.evaluate(() => history.replaceState(null, '', location.pathname));
  const controls = firstObservation.controls;
  const draft = controls.find((e) => e.label === '草稿').ref,
    submit = controls.find((e) => e.label === '报名').ref;
  assert.ok(!JSON.stringify(await obs()).includes('tabpilot-test-secret'));
  assert.equal(controls.find(e => e.role === 'password').value, '[已隐藏]');
  await execute('dom_fill', { ref: draft, value: '本次草稿', mode: 'replace' });
  assert.equal(await other.locator('input[name=draft]').inputValue(), '');
  const filter = controls.find((e) => e.label === '筛选').ref;
  await p.evaluate(() => {
    const cover = document.createElement('div');
    cover.id = 'test-cover';
    cover.style.cssText = 'position:fixed;inset:0;z-index:9999;background:white';
    document.body.append(cover);
  });
  const coveredPage = await ok(invoke('observe', binding));
  assert.equal(coveredPage.controls.find((c) => c.ref === filter)?.blocked, true);
  const coveredClick = await invoke('prepareAction', binding, 'dom_click', { ref: filter });
  assert.equal(coveredClick.error, 'needs_observation');
  assert.match(coveredClick.message, /遮挡/);
  await p.locator('#test-cover').evaluate((el) => el.remove());
  assert.ok(!(await ok(invoke('observe', binding))).controls.find((c) => c.ref === filter)?.blocked);
  assert.equal((await prepare('dom_click', { ref: filter })).confirmation, null);
  await execute('dom_click', { ref: filter });
  assert.equal(await p.locator('#filter').getAttribute('data-applied'), '1');
  await p.locator('#filter').evaluate((button) => {
    const result = document.createElement('output');
    button.after(result);
    button.addEventListener('click', () => {
      result.textContent = '正在查询';
      setTimeout(() => { result.textContent = '测试 Topic：consumer-a'; }, 350);
    }, { once: true });
  });
  const asyncQuery = await worker.evaluate(async ({ binding, ref }) => {
    const conversation = await historyStore.createConversation('异步查询');
    const task = await historyStore.startRun(conversation.id, '筛选后读取结果');
    await historyStore.updateRun(task.id, { tabId: binding.tabId });
    const feedback = [];
    const native = {
      request: async (method, params) => {
        if (method !== 'fixture.sample') throw new Error('Unused in this fixture');
        const result = params.input.findLast((item) => item.role === 'toolResult');
        if (!result) return { name: 'dom_click', id: 'async-filter', args: { externalEffect: false, confirmBeforeAction: false, ref, waitForText: ['consumer-', '暂无结果', '无权限'] } };
        feedback.push(JSON.parse(result.content));
        return { text: 'consumer-a' };
      },
    };
    const run = new PiTurn(task, binding, native, () => {});
    await run.step();
    await run.step();
    return { feedback, actions: (await historyStore.listActions(task.id)).map((action) => action.tool) };
  }, { binding, ref: filter });
  assert.deepEqual(asyncQuery.actions, ['dom_click']);
  assert.deepEqual(asyncQuery.feedback[0].data.observation, {
    status: 'matched', evidence: ['测试 Topic：consumer-a'],
  });
  // Replay the interleaved screenshot/read/click pattern against a real button.
  const position = await p.locator('#filter').evaluate(el => {
    window.fixtureClicks = 0;
    el.addEventListener('click', () => window.fixtureClicks++);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const repeated = await worker.evaluate(async ({ binding, position, filter }) => {
    const chat = await historyStore.createConversation('重复点击');
    const task = await historyStore.startRun(chat.id, '查看消费组');
    await historyStore.updateRun(task.id, { tabId: binding.tabId });
    let round = 0;
    const feedback = [];
    const native = { request: async (_method, params) => {
      round++;
      if (round === 11) {
        const rejected = JSON.parse(params.input.findLast(i => i.role === 'toolResult').content);
        if (!rejected.retryBlocked || rejected.dispatched) throw Error('Missing rejection');
        return { text: '已核对重复操作' };
      }
      if (round % 3 === 0) feedback.push(JSON.parse(params.input.findLast(i => i.role === 'toolResult').content));
      let name = 'dom_observe', args = {};
      if (round === 10) {
        name = 'dom_click';
        args = { ref: filter };
      } else if (round % 3 === 1) {
        name = 'cdp_screenshot';
      } else if (round % 3 === 2) {
        const output = params.input.findLast(item => item.role === 'toolResult');
        const shot = JSON.parse(output.content).data;
        name = 'cdp_click';
        args = { snapshot: shot.snapshot,
          x: Math.round(position.x * shot.imageWidth / shot.viewport.width) + (round === 8 ? 2 : 0),
          y: Math.round(position.y * shot.imageHeight / shot.viewport.height),
          waitForText: ['未出现的消费组列表' + round] };
      }
      if (name === 'dom_click' || name === 'cdp_click')
        args = { externalEffect: false, confirmBeforeAction: false, waitForText: [], ...args };
      return { id: 'attempt-' + round, name, args };
    } };
    const run = new PiTurn(task, binding, native, () => {});
    for (let i = 0; i < 11 && !run.done; i++) await run.step();
    return { task: await historyStore.getRun(task.id), actions: await historyStore.listActions(task.id), feedback };
  }, { binding, position, filter });
  assert.equal(repeated.task.status, 'completed', JSON.stringify(repeated));
  assert.equal(await p.evaluate(() => window.fixtureClicks), 3);
  assert.deepEqual(repeated.actions.filter(a => a.tool === 'cdp_click').map(a => a.result.progress.count), [1, 2, 3]);
  const storedClicks = repeated.actions.filter(a => a.tool === 'cdp_click').map(a => a.result);
  const delivery = { role: 'button', label: '筛选', delivery: 'matched' };
  for (const item of storedClicks) assert.deepEqual(item.target, delivery);
  for (const item of repeated.feedback) assert.deepEqual(item.target, { ref: filter, ...delivery });
  for (const item of [...storedClicks, ...repeated.feedback]) {
    assert.match(item.summary, /命中.*筛选/);
    assert.match(item.summary, /未达预期/);
  }
  assert.match(repeated.feedback[0].summary, /核对目标/);
  assert.equal(repeated.actions.find(a => a.callId === 'attempt-10').status, 'rejected');
  console.log('Repeated-click fixture passed: 3 dispatched clicks, 3 unmet expectations, fourth click blocked across executors.');
  const late = await worker.evaluate(async ({ binding, filter }) => {
    const chat = await historyStore.createConversation('迟到的核验结果');
    const task = await historyStore.startRun(chat.id, '查询列表');
    await historyStore.updateRun(task.id, { tabId: binding.tabId });
    let round = 0;
    const native = { request: async () => {
      round++;
      if (round === 2) await chrome.scripting.executeScript({
        target: { tabId: binding.tabId }, func: () => {
          const result = document.createElement('output');
          result.textContent = '延迟列表已可见';
          document.querySelector('#filter').after(result);
        },
      });
      if (round === 3)
        return { text: '延迟列表已可见' };
      return { id: 'late-' + round, name: 'dom_click', args: { externalEffect: false, confirmBeforeAction: false, ref: filter, waitForText: ['延迟列表已可见'] } };
    } };
    const run = new PiTurn(task, binding, native, () => {});
    for (let i = 0; i < 3; i++) await run.step();
    return { task: await historyStore.getRun(task.id), actions: await historyStore.listActions(task.id) };
  }, { binding, filter });
  assert.equal(late.task.status, 'completed');
  assert.equal(late.actions.find(a => a.callId === 'late-2').status, 'rejected');
  assert.equal(await p.evaluate(() => window.fixtureClicks), 4, 'Only one additional click for the late result');
  const oldTarget = (await prepare('dom_click', { ref: filter })).clickTarget;
  await p.locator('#filter').evaluate(el => el.replaceWith(el.cloneNode(true)));
  const replacement = (await obs()).controls.find(c => c.label === '筛选').ref;
  const newTarget = (await prepare('dom_click', { ref: replacement })).clickTarget;
  assert.notEqual(oldTarget.ref, newTarget.ref);
  assert.equal(oldTarget.stableId, newTarget.stableId);
  for (const mode of ['link', 'script', 'cross-site']) {
    await p.bringToFront();
    await p.evaluate((mode) => {
      document.querySelector('#popup-test-fieldset')?.remove();
      const url = new URL('/topic/detail', location.href);
      if (mode === 'cross-site') url.hostname = 'localhost';
      const el = document.createElement(mode === 'link' ? 'a' : 'button');
      el.id = 'popup-test';
      el.textContent = '打开主题详情';
      if (mode === 'link') {
        el.href = url.href;
        el.target = '_blank';
        el.rel = 'noopener';
      } else {
        el.onclick = () => window.open(url.href, '_blank');
      }
      const group = document.createElement('fieldset');
      group.id = 'popup-test-fieldset';
      group.append(el);
      document.body.prepend(group);
    }, mode);
    const ref = (await obs()).controls.find(c => c.label === '打开主题详情').ref;
    const detail = context.waitForEvent('page');
    detail.catch(() => {});
    const result = await worker.evaluate(async ({ binding, ref }) => {
      const chat = await historyStore.createConversation('新标签页查询');
      const task = await historyStore.startRun(chat.id, '查询消费组');
      await historyStore.updateRun(task.id, { tabId: binding.tabId });
      let turns = 0, sawDetail = false;
      const native = {
        request: async (method, params) => {
          if (method !== 'fixture.sample') throw Error(method);
          if (++turns === 1) return { name: 'dom_click', id: 'topic-detail', args: { externalEffect: false, confirmBeforeAction: false, ref, waitForText: ['consumer-popup'] } };
          sawDetail = params.input.some(item => typeof item.content === 'string' &&
            item.content.includes('consumer-popup') && item.content.includes('/topic/detail'));
          return { text: '已读取消费组' };
        },
      };
      const run = new PiTurn(task, binding, native, () => {});
      await run.step();
      await run.step();
      return { task: await historyStore.getRun(task.id), target: run.target, sawDetail, turns, actions: await historyStore.listActions(task.id) };
    }, { binding, ref });
    assert.ok(result.target.tabId !== binding.tabId || /跨站/.test(result.task.detail), mode + ' ' + JSON.stringify(result));
    const popup = await detail;
    await popup.waitForLoadState();
    if (mode === 'cross-site') {
      assert.equal(result.turns, 1);
      assert.equal(result.task.status, 'uncertain');
      assert.match(result.task.detail, /跨站/);
      assert.equal(await popup.locator('html').getAttribute('data-tabpilot-document'), null);
    } else {
      assert.notEqual(result.target.tabId, binding.tabId, mode);
      assert.equal(result.task.tabId, result.target.tabId);
      assert.equal(result.target.marker, await popup.locator('html').getAttribute('data-tabpilot-document'));
      assert.equal(result.sawDetail, true);
      assert.equal(result.task.status, 'completed');
    }
    await popup.close();
  }
  await p.locator('#popup-test-fieldset').evaluate(el => el.remove());
  console.log('Same-origin noopener link and window.open continued on detail pages; cross-site popup stayed unbound.');
  const range = controls.find((e) => e.label === '数值').ref;
  assert.equal((await prepare('cdp_key', { ref: range, key: 'ArrowRight' })).confirmation, null);
  await execute('cdp_key', { ref: range, key: 'ArrowRight' });
  assert.equal(await p.locator('input[type=range]').inputValue(), '51');
  const first = await prepare('dom_click', { ref: submit });
  assert.ok(first.confirmation.includes('本次草稿'));
  await rejected(invoke('execute', binding, 'dom_click', { ref: submit }, null), 'confirmation');
  await p.locator('input[name=draft]').fill('变更草稿');
  await rejected(
    invoke('execute', binding, 'dom_click', { ref: submit }, first.confirmation),
    'confirmation',
  );
  const second = await prepare('dom_click', { ref: submit });
  await execute('dom_click', { ref: submit }, second.confirmation);
  assert.equal(await p.locator('body').getAttribute('data-submits'), '1');
  const item = controls.find((e) => e.label === '商品 A').ref;
  await p.locator('#item').evaluate((b) => {
    b.textContent = '商品 B';
    b.parentElement.dataset.id = 'B';
  });
  await rejected(invoke('prepareAction', binding, 'dom_click', { ref: item }), 'needs_observation');
  const shot = await ok(invoke('execute', binding, 'cdp_screenshot', {}, null, undefined, false));
  assert.equal(shot.data.screenshotMode, 'masked');
  assert.match(shot.image, /^data:image\/jpeg;base64,/);
  const maskPixel = await p.evaluate(async (image) => {
    const img = await createImageBitmap(await (await fetch(image)).blob()),
      canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const rect = document.querySelector('#pwd').getBoundingClientRect();
    return [
      ...ctx.getImageData(
        ((rect.left + 10) * img.width) / innerWidth,
        ((rect.top + 10) * img.height) / innerHeight,
        1,
        1,
      ).data,
    ].slice(0, 3);
  }, shot.image);
  assert.ok(
    maskPixel.every((channel) => Math.abs(channel - 41) < 6),
    'sensitive field must be masked',
  );
  const exerciseDrag = async (current) => {
    const box = await p.locator('#slider').boundingBox();
    const px = current.data.imageWidth / current.data.viewport.width,
      py = current.data.imageHeight / current.data.viewport.height;
    const args = {
      snapshot: current.data.snapshot,
      x: (box.x + 10) * px,
      y: (box.y + 10) * py,
      endX: (box.x + 100) * px,
      endY: (box.y + 10) * py,
    };
    const { confirmation } = await prepare('cdp_drag', args);
    assert.equal(confirmation, null);
    await execute('cdp_drag', args, confirmation);
    assert.ok(Math.abs(Number(await p.locator('#slider').getAttribute('data-position')) - 100) <= 1);
  };
  await exerciseDrag(shot);
  const canvasRef = controls.find((c) => c.role === 'canvas').ref;
  const crop = await execute('cdp_inspect_control', { ref: canvasRef });
  assert.ok(crop.data.imageWidth < crop.data.viewport.width && crop.data.cropCss.x > 0);
  const frac = { snapshot: crop.data.snapshot, x: 0.1, y: 0.5, endX: 0.5, endY: 0.5 };
  assert.equal((await prepare('cdp_drag_relative', frac)).confirmation, null);
  await execute('cdp_drag_relative', frac);
  assert.ok(Math.abs(Number(await p.locator('#slider').getAttribute('data-position')) - 101) <= 1);
  // A cropped track exposes geometric endpoints and the actual colored handle.
  await p.locator('#slider').evaluate((c) => {
    const ctx = c.getContext('2d');
    const draw = () => {
      ctx.fillStyle = '#f2f4f5';
      ctx.fillRect(0, 0, 200, 50);
      ctx.fillStyle = '#444';
      ctx.fillRect(17, 23, 166, 3);
      ctx.fillStyle = '#087ab2';
      ctx.beginPath();
      ctx.arc(+c.dataset.handle, 24, 8, 0, 2 * Math.PI);
      ctx.fill();
    };
    c.dataset.handle = '154';
    draw();
    c.addEventListener('pointerdown', (e) => {
      c.dataset.from = String(e.clientX - c.getBoundingClientRect().left - 1);
    });
    c.addEventListener('pointerup', (e) => {
      c.dataset.handle = String(Math.round(e.clientX - c.getBoundingClientRect().left - 1));
      draw();
    });
  });
  const geometry = await execute('cdp_inspect_control', { ref: canvasRef });
  assert.equal(geometry.data.detectedSlider.axis, 'horizontal');
  await execute('cdp_move_slider', { snapshot: geometry.data.snapshot, fraction: 0.5 });
  assert.ok(Math.abs(Number(await p.locator('#slider').getAttribute('data-from')) - 154) <= 2);
  assert.ok(Math.abs(Number(await p.locator('#slider').getAttribute('data-handle')) - 100) <= 2);
  await p.locator('#slider').evaluate((c) => {
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#087ab2';
    ctx.beginPath();
    ctx.arc(50, 24, 8, 0, 2 * Math.PI);
    ctx.fill();
  });
  const ambiguous = await execute('cdp_inspect_control', { ref: canvasRef });
  assert.equal(ambiguous.data.detectedSlider, undefined);
  await rejected(
    invoke('prepareAction', binding, 'cdp_move_slider', { snapshot: ambiguous.data.snapshot, fraction: 0.5 }),
    'needs_observation',
  );
  // Changing the page must invalidate the screenshot even when the URL stays constant.
  await p.locator('#pwd').evaluate((el) => el.remove());
  await p.locator('#mirror').evaluate((el) => el.remove());
  const rect = await p.locator('#slider').boundingBox();
  await rejected(
    invoke('prepareAction', binding, 'cdp_click', {
      snapshot: shot.data.snapshot,
      x: rect.x + 5,
      y: rect.y + 5,
    }),
    'needs_observation',
  );
  await exerciseDrag(await execute('cdp_screenshot', {}));
  const oldZoom = await execute('cdp_screenshot', {});
  await worker.evaluate((id) => chrome.tabs.setZoom(id, 1.5), binding.tabId);
  await p.waitForFunction(() => devicePixelRatio >= 1.4);
  await rejected(
    invoke('prepareAction', binding, 'cdp_click', { snapshot: oldZoom.data.snapshot, x: 20, y: 20 }),
    'needs_observation',
  );
  await exerciseDrag(await execute('cdp_screenshot', {}));
  const oldScroll = await execute('cdp_screenshot', {});
  await execute('dom_scroll', { axis: 'y', target: 'document', delta: 150 });
  await rejected(
    invoke('prepareAction', binding, 'cdp_click', { snapshot: oldScroll.data.snapshot, x: 20, y: 20 }),
    'needs_observation',
  );
  await execute('dom_scroll', { axis: 'y', target: 'document', delta: 1550 });
  assert.match((await obs()).text, /下方结果行/);
  await rejected(
    invoke('prepareAction', binding, 'dom_navigate', { url: 'https://example.org/' }),
    'origin_changed',
  );
  await execute('dom_navigate', { url: url + 'alpha' });
  await p.waitForURL(url + 'alpha');
  await rejected(invoke('observe', binding), 'stale_document');
  const newBinding = await ok(invoke('bindTab', binding.tabId, binding.origin));
  assert.equal((await ok(invoke('observe', newBinding))).url, url + 'alpha');
  await p.goto(url.replace('127.0.0.1', 'localhost'));
  await rejected(invoke('observe', newBinding), 'origin_changed');
  assert.equal(await other.locator('body').getAttribute('data-submits'), '0');
  catalog = await startSite();
  await p.goto(catalog.url + '/products?variant=canvas&seed=1&run=geometry');
  const product = await ok(invoke('bindTab', binding.tabId));
  for (const zoom of [1, 1.5]) {
    await worker.evaluate(({ id, zoom }) => chrome.tabs.setZoom(id, zoom), { id: binding.tabId, zoom });
    await p.waitForFunction((n) => Math.abs(devicePixelRatio - n) < 0.05, zoom);
    const productRef = (await ok(invoke('observe', product))).controls.find((c) => c.role === 'canvas').ref;
    const targetFraction = zoom === 1 ? 0.5 : 0.75,
      expected = zoom === 1 ? 500 : 750;
    const image = await ok(invoke('execute', product, 'cdp_inspect_control', { ref: productRef }, null));
    assert.equal(image.data.detectedSlider?.axis, 'horizontal', JSON.stringify(image.data));
    await ok(
      invoke(
        'execute',
        product,
        'cdp_move_slider',
        { snapshot: image.data.snapshot, fraction: targetFraction },
        null,
      ),
    );
    assert.equal(await p.locator('#price').textContent(), '当前上限 ' + expected + ' 元');
  }
  console.log(
    'Chrome adapter checks passed: asynchronous query evidence in one model tool call, visual detection of a single slider, ambiguous controls rejected, product fixture selected 500 and 750 at distinct zoom settings, same-URL isolation, private text and pixels, changed confirmation, reused control, actual DOM submit, actual CDP drags at 100% and 150%, stale viewport/document and cross-origin navigation.',
  );
} finally {
  await context?.close();
  bridge.close();
  await catalog?.close();
  if (site.listening) await new Promise((resolve) => site.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
