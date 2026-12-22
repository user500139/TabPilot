import assert from 'node:assert/strict';

export async function checkCustomControls({ p, binding, invoke, ok, rejected }) {
  await p.evaluate(() => {
    const root = document.createElement('fieldset');
    root.id = 'custom-controls';
    root.innerHTML = `
      <table><tr><td><span id="name" style="cursor:pointer"><span>demo_item_delete_topic</span></span></td></tr></table>
      <div role="dialog"><span onclick="">confirm_delete_account</span></div>
      <span onclick="">account_delete_now</span>
      <div data-sensitive id="private-name">保密  示例</div>
      <span aria-labelledby="private-name" style="cursor:pointer">公开入口</span>
      <span id="view" onclick="this.dataset.open='yes'">查看</span>
      <a style="cursor:pointer">无地址入口</a>
      <button style="cursor:pointer"><span>原生按钮</span></button>
      <span tabindex="0">键盘入口</span>
      <span id="listener">监听入口</span>
      <span style="cursor:pointer" aria-disabled="true">不可用入口</span>
      <span style="cursor:pointer; opacity:0">不可见入口</span>
      <span data-private style="cursor:pointer">保护内容</span>
      <span style="cursor:pointer"><span data-private>保护内容</span>隐藏父级</span>
      <span style="cursor:pointer">Delete</span>
      <span>普通文本</span>`;
    document.body.prepend(root);
    root.querySelector('#listener').addEventListener('click', () => root.dataset.open = 'listener');
    root.querySelector('#name').addEventListener('click', () => root.dataset.open = 'name');
  });
  const root = p.locator('#custom-controls');
  const observe = () => ok(invoke('observe', binding));
  const prepare = ref => ok(invoke('prepareAction', binding, 'dom_click', { ref }));
  const click = async ref => {
    const { confirmation } = await prepare(ref);
    await ok(invoke('execute', binding, 'dom_click', { ref }, confirmation));
  };
  try {
    const page = await observe();
    const find = label => page.controls.filter(c => c.label === label);
    const [name] = find('demo_item_delete_topic');
    assert.equal(name?.role, 'clickable', 'custom text entry must get a ref');
    assert.equal(find(name.label).length, 1, 'pointer cursor inherited by children');
    assert.equal(find('原生按钮').length, 1);
    assert.equal(find('原生按钮')[0].role, 'button');
    assert.equal(find('无地址入口')[0].href, undefined);
    assert.equal(find('键盘入口').length, 1);
    assert.equal(find('普通文本').length, 0);
    assert.equal(find('不可见入口').length, 0);
    assert.ok(!JSON.stringify(page).includes('保护内容'));
    assert.doesNotMatch(JSON.stringify(page), /保密/);
    assert.doesNotMatch(JSON.stringify(await prepare(find('公开入口')[0].ref)), /保密/);
    assert.equal(find('不可用入口')[0].disabled, true);
    await rejected(invoke('prepareAction', binding, 'dom_click', { ref: find('不可用入口')[0].ref }), 'needs_observation');
    assert.equal((await prepare(name.ref)).submissionKeyMaterial, undefined);
    assert.ok((await prepare(find('Delete')[0].ref)).submissionKeyMaterial);
    assert.ok((await prepare(find('confirm_delete_account')[0].ref)).submissionKeyMaterial);
    assert.ok((await prepare(find('account_delete_now')[0].ref)).submissionKeyMaterial);
    const point = async selector => {
      const shot = (await ok(invoke('execute', binding, 'cdp_screenshot', {}, null))).data;
      const box = await root.locator(selector).boundingBox();
      return {
        snapshot: shot.snapshot,
        x: Math.round((box.x + box.width / 2) * shot.imageWidth / shot.viewport.width),
        y: Math.round((box.y + box.height / 2) * shot.imageHeight / shot.viewport.height),
      };
    };
    const privateClick = await ok(invoke('prepareAction', binding, 'cdp_click', await point(':scope > [data-private]')));
    assert.doesNotMatch(JSON.stringify(privateClick), /保护内容/);
    const coords = await point('#name > span');
    const { clickTarget, confirmation } = await ok(invoke('prepareAction', binding, 'cdp_click', coords));
    assert.equal(clickTarget.ref, name.ref);
    assert.equal(clickTarget.label, name.label);
    assert.equal(clickTarget.role, 'clickable');
    assert.equal(clickTarget.point, undefined);
    await rejected(invoke('execute', binding, 'cdp_click', coords, confirmation, 'wrong-ref'), 'needs_observation');
    assert.equal(await root.getAttribute('data-open'), null);
    const result = await ok(invoke('execute', binding, 'cdp_click', coords, confirmation, name.ref));
    assert.equal(result.receipt.delivery, 'matched');
    assert.equal(await root.getAttribute('data-open'), 'name');
    await root.evaluate(el => delete el.dataset.open);
    await click(name.ref);
    assert.equal(await root.getAttribute('data-open'), 'name');
    await click(find('查看')[0].ref);
    assert.equal(await root.locator('#view').getAttribute('data-open'), 'yes');
    const clickView = async () => {
      const coords = await point('#view');
      const { confirmation, clickTarget } = await ok(invoke('prepareAction', binding, 'cdp_click', coords));
      return (await ok(invoke('execute', binding, 'cdp_click', coords, confirmation, clickTarget.ref))).receipt;
    };
    // A synthetic click at the same coordinates must not substitute for a browser event.
    await p.evaluate(() => {
      window.addEventListener('click', event => {
        event.stopImmediatePropagation();
        event.target.dispatchEvent(new MouseEvent('click', { clientX: event.clientX, clientY: event.clientY }));
      }, { capture: true, once: true });
    });
    assert.equal((await clickView()).delivery, 'unverified');
    // The browser retargets the click to the common ancestor of down and up.
    await root.locator('#view').evaluate(el =>
      el.addEventListener('mousedown', () => el.style.pointerEvents = 'none', { once: true }));
    assert.deepEqual(await clickView(), {
      delivery: 'different', actual: { label: '<fieldset>', role: 'surface' },
    });
    await root.locator('#name').evaluate(el => el.style.cursor = 'auto');
    await rejected(invoke('prepareAction', binding, 'dom_click', { ref: name.ref }), 'needs_observation');
    assert.equal(find('监听入口').length, 0);
    const deep = await ok(invoke('execute', binding, 'cdp_find_clickables', {}, null));
    const listener = deep.data.controls.find(c => c.label === '监听入口');
    assert.equal(listener?.role, 'clickable');
    assert.ok(!JSON.stringify(deep).includes('保护内容'));
    assert.equal((await observe()).controls.find(c => c.label === '监听入口').ref, listener.ref);
    await click(listener.ref);
    assert.equal(await root.getAttribute('data-open'), 'listener');
    console.log('Custom controls passed: native, pointer, onclick, tabindex, listener-only, hidden, disabled, private and stale targets.');
  } finally {
    await root.evaluate(el => el.remove());
  }
}
