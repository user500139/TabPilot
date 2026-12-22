import assert from 'node:assert/strict';

// Run against the isolated loopback page in extension/browser/chrome-check.mjs.
export async function checkActionRisk({ p, worker, binding, invoke, ok, rejected }) {
  await p.evaluate(() => {
    const box = document.createElement('section');
    box.id = 'actions';
    box.style.minHeight = '100vh';
    box.innerHTML = `
      <fieldset><nav style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
        <button role="tab">已发送 (2)</button>
        <span role="menuitem" tabindex="0">发送记录</span>
        <span onclick="">查看删除历史</span>
        <a href="/receipts">查询本次报名回执</a>
        <a href="/view">Sender details</a>
        <a href="/deleted">删除记录</a>
        <a href="/orders">确认收货</a>
        <a href="/audit">提交审批记录</a>
        <a href="/delete?id=5">操作</a>
        <span role="menuitem" tabindex="0">彻底删除</span>
        <span onclick="">再次发送</span>
        <button aria-label="查看历史">立即支付</button>
      </nav></fieldset>
      <button type="button">发送邮件</button>
      <button type="button">发送消息</button>
      <button type="button">删除订单</button>
      <button type="button">删除商品</button>
      <button type="button">删除记录</button>
      <section><button type="button">发送验证码</button></section>
      <button type="button">提交审批</button>
      <button type="button">发布文章</button>
      <button type="button">保存设置</button>
      <button type="button">清空购物车</button>
      <button type="button">提交申请</button>
      <button type="button">支付 ¥199</button>
      <input type="search" aria-label="站内检索"><input disabled aria-label="状态">
      <nav><input aria-label="导航"></nav><input aria-label="操作对象">
      <form role="search" action="/search">
        <input type="search" aria-label="关键词"><button>搜索</button>
        <button formaction="/delete">查询</button><button type="submit">保存搜索</button>
      </form>
      <form id="compose" action="/outbox" method="post">
        <input aria-label="地址" name="address" value="test@example.invalid">
        <input type="hidden" name="route" value="internal-recipient">
        <button type="button">查看发送历史</button>
        <button type="submit">发送</button>
      </form>
      <form action="/profile"><input type="submit" value="继续"></form>
      <form action="/account"><input type="password" value="private-fixture"><button>保存</button></form>
      <fieldset><button type="button">执行</button>
      <table><tr data-row-key="1"><td>记录 A</td><td><button>删除</button></td></tr>
        <tr data-row-key="2"><td>记录 B</td><td><button>删除</button></td></tr></table></fieldset>`;
    document.body.prepend(box);
    box.addEventListener('submit', e => { e.preventDefault(); box.dataset.sent = 'yes'; });
    box.addEventListener('keydown', () => { box.dataset.keyPressed = 'yes'; });
    box.addEventListener('click', e => {
      if (e.target.matches('#compose [type=submit]')) box.dataset.clicked = 'yes';
    });
    box.querySelector('[role=menuitem]').onclick = () => { box.dataset.opened = 'yes'; };
  });
  const root = p.locator('#actions');
  const observe = async () => (await ok(invoke('observe', binding))).controls;
  let controls = await observe();
  const ref = (label, index = 0) => {
    const c = controls.filter(c => c.label === label)[index];
    assert.ok(c, 'missing control ' + label);
    return c.ref;
  };
  const prepare = (name, args) => ok(invoke('prepareAction', binding, name, args));
  const click = (label, extra = {}, index = 0) =>
    prepare('dom_click', { ref: ref(label, index), externalEffect: false, ...extra });
  const point = async selector => {
    const shot = (await ok(invoke('execute', binding, 'cdp_screenshot', {}, null))).data;
    const rect = await root.locator(selector).boundingBox();
    return {
      snapshot: shot.snapshot,
      x: Math.round((rect.x + rect.width / 2) * shot.imageWidth / shot.viewport.width),
      y: Math.round((rect.y + rect.height / 2) * shot.imageHeight / shot.viewport.height),
    };
  };
  try {
    for (const label of ['已发送 (2)', '发送记录', '查看删除历史', '查询本次报名回执', 'Sender details',
        '搜索', '查看发送历史', '提交审批记录', '删除记录']) {
      const action = await click(label);
      assert.equal(action.submissionKeyMaterial, undefined, label);
      assert.equal(action.confirmation, null, label);
    }
    const review = await click('发送记录', { confirmBeforeAction: true });
    assert.ok(review.confirmation);
    assert.equal(review.submissionKeyMaterial, undefined);
    assert.equal((await prepare('pw_click', { ref: ref('发送记录') })).submissionKeyMaterial, undefined);
    const menu = await point('nav [role=menuitem]:first-of-type');
    assert.equal((await prepare('cdp_click', menu)).submissionKeyMaterial, undefined);
    await ok(invoke('execute', binding, 'dom_click', { ref: ref('发送记录') }, null));
    assert.equal(await root.getAttribute('data-opened'), 'yes');
    assert.equal((await prepare('cdp_key', { ref: ref('关键词'), key: 'Enter' })).submissionKeyMaterial, undefined);
    for (const label of ['发送', '彻底删除', '再次发送', '查看历史', '操作', '查询', '保存搜索', '继续',
        '发送邮件', '发送消息', '删除订单', '提交申请', '支付 ¥199', '确认收货', '删除商品', '发送验证码',
        '提交审批', '发布文章', '保存设置', '清空购物车']) {
      const prepared = await click(label);
      assert.ok(prepared.confirmation && prepared.submissionKeyMaterial, label);
    }
    assert.ok((await click('删除记录', {}, 1)).submissionKeyMaterial);
    assert.notEqual((await click('删除')).submissionKeyMaterial, (await click('删除', {}, 1)).submissionKeyMaterial);
    assert.equal((await click('执行')).submissionKeyMaterial, undefined);
    assert.ok((await click('执行', { externalEffect: true })).submissionKeyMaterial);
    const free = await click('发送消息');
    await root.evaluate(box => {
      for (const input of box.querySelectorAll('input[type=search],input:disabled,nav input')) input.value = 'query';
    });
    assert.equal((await click('发送消息')).submissionKeyMaterial, free.submissionKeyMaterial);
    await root.locator('[aria-label=操作对象]').evaluate(input => input.value = 'another recipient');
    assert.notEqual((await click('发送消息')).submissionKeyMaterial, free.submissionKeyMaterial);
    const custom = await point('fieldset > button');
    assert.ok((await prepare('cdp_click', { ...custom, externalEffect: true })).submissionKeyMaterial);
    const save = await click('保存');
    assert.ok(save.submissionKeyMaterial);
    assert.match(save.confirmation, /已隐藏/);
    assert.doesNotMatch(JSON.stringify(save), /private-fixture/);
    await root.locator('input[type=password]').evaluate(input => input.value = 'changed-private-fixture');
    await rejected(invoke('execute', binding, 'dom_click', { ref: ref('保存') }, save.confirmation), 'confirmation');
    assert.equal(await root.getAttribute('data-sent'), null);
    const send = await click('发送');
    const same = { ref: ref('发送'), externalEffect: false, confirmBeforeAction: true };
    const enter = { ref: ref('地址'), key: 'Enter', externalEffect: false };
    assert.deepEqual(JSON.parse(send.submissionKeyMaterial), {
      origin: new URL(p.url()).origin, target: new URL('/outbox', p.url()).href, label: '发送',
      fields: ['地址 = test@example.invalid'],
    });
    assert.doesNotMatch(JSON.stringify(send), /internal-recipient|private-fixture/);
    for (const [name, args] of [
      ['pw_click', same], ['cdp_key', enter], ['cdp_key', { ...same, key: 'Space' }],
      ['cdp_click', { ...await point('#compose button[type=submit]'), externalEffect: false }],
    ]) assert.equal((await prepare(name, args)).submissionKeyMaterial, send.submissionKeyMaterial, name);
    const form = root.locator('#compose');
    // Re-rendering changes refs. The effect still belongs to the same form.
    await form.evaluate(f => f.replaceWith(f.cloneNode(true)));
    controls = await observe();
    const after = await click('发送');
    assert.equal(after.submissionKeyMaterial, send.submissionKeyMaterial);
    await form.locator('input[type=hidden]').evaluate(input => input.value = 'different');
    await rejected(invoke('execute', binding, 'dom_click', { ref: ref('发送') }, after.confirmation), 'confirmation');
    const rerouted = await click('发送');
    await form.evaluate(f => { f.action = '/changed'; });
    await rejected(invoke('execute', binding, 'dom_click', { ref: ref('发送') }, rerouted.confirmation), 'confirmation');
    const keyArgs = { ref: ref('地址'), key: 'Enter' };
    const address = form.locator('input[name=address]');
    for (const mode of ['sync', 'microtask', 'redirect']) {
      await address.evaluate((input, mode) => {
        input.blur();
        input.value = 'original';
        input.onfocus = () => {
          if (mode === 'sync') input.value = 'changed';
          else queueMicrotask(() => {
            if (mode === 'redirect') document.querySelector('#actions input[type=search]').focus();
            else input.value = 'changed';
          });
        };
      }, mode);
      const keyed = await prepare('cdp_key', keyArgs);
      const out = await invoke('execute', binding, 'cdp_key', keyArgs, keyed.confirmation);
      assert.ok(out.error === 'confirmation' || mode === 'redirect' && out.error === 'needs_observation', mode);
    }
    assert.equal(await root.getAttribute('data-key-pressed'), null);
    await address.evaluate(input => { input.onfocus = null; });
    const sendButton = '#compose button[type=submit]';
    await root.locator(sendButton).evaluate(b => b.addEventListener('mousedown', () => {
      b.form.querySelector('input[name=address]').value = 'redirected';
    }, { once: true }));
    const coordinates = await point(sendButton);
    const guarded = await prepare('cdp_click', coordinates);
    await rejected(invoke('execute', binding, 'cdp_click', coordinates, guarded.confirmation, guarded.clickTarget.ref),
      'confirmation');
    assert.equal(await root.getAttribute('data-clicked'), null);
    assert.equal(await root.getAttribute('data-sent'), null);
    const args = { ref: ref('发送') };
    for (const [name, params, phase] of [
      ['dom_click', args, 'check'], ['pw_click', args, 'arm_gate'], ['cdp_key', keyArgs, 'arm_gate'],
      ['cdp_click', await point(sendButton), 'arm_click'],
    ]) {
      const result = await worker.evaluate(async ({ binding, name, params, phase }) => {
        const rpc = async () => ({ ready: true });
        if (name === 'pw_click') await api.connectPlaywright(binding, rpc);
        const abort = new AbortController();
        params = { externalEffect: false, confirmBeforeAction: false, waitForText: [], ...params };
        const { confirmation, clickTarget } = await api.prepareAction(binding, name, params);
        const original = chrome.scripting.executeScript;
        chrome.scripting.executeScript = async details => {
          const result = await original.call(chrome.scripting, details);
          if (details.args?.[0] === phase) abort.abort();
          return result;
        };
        try {
          await api.executeAction(binding, name, params, rpc, confirmation, abort.signal, clickTarget?.ref);
        } catch (error) {
          const [state] = await original.call(chrome.scripting, {
            target: { tabId: binding.tabId },
            func: () => !!(globalThis.__tabPilotBrowser.gate || globalThis.__tabPilotBrowser.clickProbe),
          });
          return { error: error.code, armed: state.result };
        } finally {
          chrome.scripting.executeScript = original;
          if (name === 'pw_click') await api.releasePlaywright(binding, rpc);
        }
      }, { binding, name, params, phase });
      assert.deepEqual(result, { error: 'cancelled', armed: false }, name);
    }
    assert.equal(await root.getAttribute('data-clicked'), null);
    assert.equal(await root.getAttribute('data-sent'), null);
    // A verified target with no intervening change must still work.
    const normal = await prepare('cdp_key', keyArgs);
    await ok(invoke('execute', binding, 'cdp_key', keyArgs, normal.confirmation));
    assert.equal(await root.getAttribute('data-sent'), 'yes');
    console.log('Action classification passed: read-only views, search, custom actions, consistent submission keys and approval rechecks.');
  } finally {
    await root.evaluate(box => box.remove());
  }
}
