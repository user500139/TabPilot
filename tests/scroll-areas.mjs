import assert from 'node:assert/strict';

export async function checkScrollAreas({ p, binding, invoke, ok, rejected }) {
  const observe = () => ok(invoke('observe', binding));
  const move = async (target, delta, axis = 'y') =>
    (await ok(invoke('execute', binding, 'dom_scroll', { axis, target, delta }, null))).data;
  await p.evaluate(() => {
    const fixture = document.createElement('div');
    fixture.id = 'nested-fixture';
    fixture.style.cssText = 'position:fixed;inset:0;background:white;display:flex;gap:8px;z-index:10000';
    fixture.innerHTML = `
      <nav aria-label="侧栏" style="overflow:auto;height:190px;width:130px">
        菜单<div style="height:900px"></div>末项
      </nav>
      <main aria-label="详情" style="overflow-y:auto;height:230px;width:360px">
        <a download href="/sample">下载</a><span role="tab" onclick="">栏目</span>
        <div style="height:245px">第一项</div>
        <button>下一项</button>
        <div style="height:420px"></div><p id="late-line">加载中</p>
      </main>
      <pre aria-label="日志" style="height:80px;line-height:20px;overflow:auto;width:140px">首行\n${'中间行\n'.repeat(60)}末行</pre>
      <div data-private aria-label="保护内容" style="overflow:auto;height:90px"><div style="height:950px">保密</div></div>`;
    document.body.append(fixture);
    const main = fixture.querySelector('main');
    main.onscroll = () => requestAnimationFrame(() => {
      if (main.scrollTop > 300) document.getElementById('late-line').textContent = '最后一项';
    });
  });
  try {
    const first = await observe();
    const panel = first.scrollAreas.find(a => a.label === '详情');
    const nav = first.scrollAreas.find(a => a.label === '侧栏');
    const log = first.scrollAreas.find(a => a.label === '日志');
    assert.match(log.preview, /首行/);
    assert.doesNotMatch(first.text, /末行/);
    assert.ok((await move(log.target, 1600)).atBottom);
    const end = await observe();
    assert.match(end.text, /末行/);
    assert.doesNotMatch(end.text, /首行/);
    assert.ok(panel && nav && panel.target !== nav.target);
    assert.match(panel.preview, /第一项/);
    assert.doesNotMatch(JSON.stringify(first), /保密|保护内容|下一项|最后一项/);
    const ref = label => first.controls.find(c => c.label === label).ref;
    const prepareKey = (label, key) => invoke('prepareAction', binding, 'cdp_key', {ref:ref(label), key});
    await ok(prepareKey('下载', 'End'));
    await rejected(prepareKey('下载', 'Enter'), 'unsupported_link');
    await rejected(invoke('prepareAction', binding, 'dom_click', {ref:ref('下载')}), 'unsupported_link');
    await rejected(invoke('execute', binding, 'cdp_key', {ref:ref('栏目'), key:'End'}, null), 'needs_observation');
    const top = await move(panel.target, 260);
    assert.equal(top.kind, 'element');
    assert.equal(top.label, '详情');
    assert.equal(top.before, 0);
    assert.equal(top.moved, 260);
    const middle = await observe();
    assert.equal(middle.scrollY, first.scrollY);
    assert.ok(middle.controls.some(c => c.label === '下一项'));
    assert.equal(middle.scrollAreas.find(a => a.target === nav.target).top, 0);
    const bottom = await move(panel.target, 702);
    assert.equal(bottom.atBottom, true);
    assert.equal(bottom.after, bottom.max);
    assert.match((await observe()).text, /最后一项/);
    assert.equal((await move(panel.target, 667)).moved, 0);
    assert.equal((await move(panel.target, -900)).atTop, true);
    assert.equal((await observe()).scrollY, first.scrollY);
    // With a retained bridge the document and elements can stay identical.
    await ok(invoke('renewBinding', binding));
    await rejected(prepareKey('下载', 'End'), 'needs_observation');
    await rejected(invoke('prepareAction', binding, 'dom_scroll', { axis: 'y', target: panel.target, delta: 100 }), 'needs_observation');
    const renewed = await observe();
    const freshPanel = renewed.scrollAreas.find(a => a.label === '详情');
    assert.notEqual(freshPanel.target, panel.target);
    assert.notEqual(renewed.controls.find(c => c.label === '下载').ref, ref('下载'));
    await ok(invoke('prepareAction', binding, 'dom_scroll', { axis: 'y', target: freshPanel.target, delta: 100 }));
    await p.locator('#nested-fixture main').evaluate(el => el.replaceWith(el.cloneNode(true)));
    await rejected(invoke('execute', binding, 'dom_scroll', { axis: 'y', target:freshPanel.target, delta:100}, null), 'needs_observation');
    assert.equal(await p.locator('#nested-fixture main').evaluate(el => el.scrollTop), 0);
    console.log('PASS targeted scroll, clipping, isolation, delayed rendering, no motion, stale area and link-key checks');
  } finally {
    await p.locator('#nested-fixture').evaluate(el => el.remove());
  }
}
