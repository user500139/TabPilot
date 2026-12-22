import assert from 'node:assert/strict';

// Synthetic orders use merged rows, a horizontally clipped detail column and
// an unrelated credential in the same search form.
export async function checkStructuredTables({ p, binding, invoke, ok, rejected }) {
  const observe = () => ok(invoke('observe', binding));
  const move = async (target, delta, axis = 'x') =>
    (await ok(invoke('execute', binding, 'dom_scroll', { target, axis, delta }, null))).data;
  await p.evaluate(() => {
    const root = document.createElement('div');
    root.id = 'orders';
    root.style.cssText = 'position:fixed;inset:0;background:white;z-index:10000';
    root.innerHTML = `
      <form><input placeholder="请输入商品密钥" value="sku-789">
      <input aria-label="API Key" value="private-input-123">
      <input readonly placeholder="选择状态"><button>查询</button></form>
      <style>#orders table{table-layout:fixed;width:840px;border-collapse:collapse}
      #orders th,#orders td{height:30px;text-align:left;white-space:nowrap}</style>
      <div aria-label="商品" style="overflow:auto;width:380px">
        <table aria-label="订单">
          <thead><tr><th rowspan="2">商品密钥</th><th colspan="2">信息</th><th rowspan="2">明细</th></tr>
          <tr><th>状态</th><th><span>API</span> <span>Key</span></th></tr></thead>
          <tbody><tr><td rowspan="0">sku-789</td><td rowspan="3">待发货</td>
            <td>private-cell-1</td><td>商品甲 <button>查看甲</button></td></tr>
          <tr><td>private-cell-2</td><td>商品乙 <button>查看乙</button></td></tr>
          <tr><td>private-cell-3</td><td>商品丙 <span hidden>hidden-copy</span></td></tr></tbody>
          <tbody><tr><td>sku-456</td><td>配送中</td><td>private-cell-4</td><td>商品丁</td></tr></tbody>
        </table>
      </div>
      <div role="grid" aria-label="库存" aria-colcount="100" aria-rowcount="300">
        <div role="row"><span role="columnheader">批次</span><span role="columnheader" aria-colindex="96">货架</span></div>
        <div role="row" aria-rowindex="21"><span role="gridcell" aria-rowspan="2">Lot-17</span>
          <span role="gridcell" aria-colindex="96">A</span></div>
        <div role="row" aria-rowindex="22"><span role="gridcell" aria-colindex="96">B</span></div>
      </div>
      <div aria-label="从右到左" dir="rtl" style="width:200px;overflow:auto"><div style="width:640px">RTL</div></div>
      <div aria-label="双向" style="width:180px;height:45px;overflow:auto"><div style="width:750px;height:180px">XY</div></div>`;
    root.querySelector('form').onsubmit = e => { e.preventDefault(); root.dataset.queried = 'yes'; };
    root.querySelector('input[readonly]').onclick = () => { root.dataset.opened = 'yes'; };
    document.body.prepend(root);
  });
  const root = p.locator('#orders');
  try {
    const initial = await observe();
    const area = initial.scrollAreas.find(a => a.label === '商品');
    assert.ok(area.maxLeft > 400 && area.max === 0 && area.left === 0);
    assert.doesNotMatch(JSON.stringify(initial), /private-cell-|private-input-|hidden-copy/);
    assert.equal(initial.controls.find(c => c.label === '请输入商品密钥').value, 'sku-789');
    assert.equal(initial.controls.find(c => c.label === 'API Key').value, '[已隐藏]');
    const table = initial.tables.find(t => t.label === '订单');
    assert.equal(table.scrollTarget, area.target);
    assert.deepEqual(table.columns, ['商品密钥', '信息 / 状态', '信息 / API Key', '明细']);
    assert.deepEqual(table.rows.map(r => r.cells), [
      ['sku-789', '待发货', '[已隐藏]', '商品甲 查看甲'],
      ['sku-789', '待发货', '[已隐藏]', '商品乙 查看乙'],
      ['sku-789', '待发货', '[已隐藏]', '商品丙'],
      ['sku-456', '配送中', '[已隐藏]', '商品丁'],
    ]);
    assert.deepEqual(table.spans.map(s => [s.row, s.column, s.rowSpan]), [[3, 1, 3], [3, 2, 3]]);
    assert.ok(!initial.controls.some(c => c.label === '查看乙'));
    const grid = initial.tables.find(t => t.label === '库存');
    assert.deepEqual(grid.columnIndexes, [1, 96]);
    assert.deepEqual(grid.rows.map(r => [r.index, ...r.cells]), [[21, 'Lot-17', 'A'], [22, 'Lot-17', 'B']]);
    assert.deepEqual([grid.rowCount, grid.columnCount], [300, 100]);
    for (const label of ['选择状态', '查询']) {
      const ref = initial.controls.find(c => c.label === label).ref;
      const prepared = await ok(invoke('prepareAction', binding, 'dom_click', { ref }));
      assert.equal(prepared.confirmation, null);
      await ok(invoke('execute', binding, 'dom_click', { ref }, null));
    }
    assert.equal(await root.getAttribute('data-opened'), 'yes');
    assert.equal(await root.getAttribute('data-queried'), 'yes');
    const end = await move(area.target, 1800);
    assert.equal(end.axis, 'x');
    assert.equal(end.atRight, true);
    assert.equal(end.moved, area.maxLeft);
    assert.equal((await move(area.target, 50)).moved, 0);
    const right = await observe();
    assert.equal(right.scrollAreas.find(a => a.target === area.target).left, end.after);
    const control = right.controls.find(c => c.label === '查看乙');
    assert.deepEqual(right.tables.find(t => t.label === '订单').rows[1].refs, [control.ref]);
    assert.equal(right.scrollY, initial.scrollY);
    assert.match(control.rowHint, /sku-789/);
    await root.locator('tbody td').first().evaluate(el => el.textContent = 'sku-222');
    await rejected(invoke('prepareAction', binding, 'dom_click', { ref: control.ref }), 'needs_observation');
    const changed = (await observe()).controls.find(c => c.label === '查看乙');
    assert.match(changed.rowHint, /sku-222/);
    assert.equal((await move(area.target, -1800)).atLeft, true);
    await rejected(invoke('prepareAction', binding, 'dom_click', { ref: changed.ref }), 'needs_observation');
    const rtl = initial.scrollAreas.find(a => a.label === '从右到左');
    assert.equal(rtl.left, rtl.maxLeft);
    assert.equal((await move(rtl.target, -1200)).atLeft, true);
    assert.equal((await move(rtl.target, 1200)).atRight, true);
    const both = initial.scrollAreas.find(a => a.label === '双向');
    await move(both.target, 40, 'y');
    await move(both.target, 75);
    const moved = (await observe()).scrollAreas.find(a => a.target === both.target);
    assert.deepEqual([moved.top, moved.left], [40, 75]);
    await root.locator('[aria-label="商品"]').evaluate(el => el.replaceWith(el.cloneNode(true)));
    await rejected(invoke('execute', binding, 'dom_scroll', { target: area.target, axis: 'x', delta: 60 }, null),
      'needs_observation');
    await root.evaluate(el => {
      el.style.position = 'absolute';
      el.style.width = 'calc(100vw + 500px)';
    });
    const doc = (await observe()).scrollAreas[0];
    assert.ok(doc.maxLeft >= 500);
    assert.equal((await move('document', 200)).moved, 200);
    assert.equal((await observe()).scrollX, 200);
    assert.equal((await move('document', -4000)).atLeft, true);
    console.log('PASS structured HTML/ARIA tables, merged rows, credentials, query, horizontal/RTL/document scrolling');
  } finally {
    await root.evaluate(el => el.remove());
  }
}
