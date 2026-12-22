import assert from 'node:assert/strict';

// Physical row numbers include a zero-height sizing row. A missing data row
// or a virtual spacer must never acquire the same coverage evidence.
export async function checkRenderedRows({ p, binding, invoke, ok }) {
  const root = p.locator('#rendered-rows');
  const read = async () => (await ok(invoke('observe', binding))).tables.find(t => t.label === 'Packages');
  await p.evaluate(() => {
    const pane = document.createElement('section');
    pane.id = 'rendered-rows';
    pane.style.cssText = 'position:fixed;inset:0;overflow:auto;z-index:20000;background:white';
    pane.innerHTML = `
      <table aria-label="Packages" style="border-spacing:0">
        <thead><tr><th>Package</th><th>Product</th></tr></thead>
        <tbody><tr aria-hidden="true"><td style="padding:0"><div></div></td><td style="padding:0"></td></tr>
          <tr><td rowspan="2">Pair</td><td>First</td></tr><tr><td>Second</td></tr>
        </tbody>
      </table>`;
    const body = pane.querySelector('tbody');
    for (let n = 0; n < 210; n++) {
      const row = body.insertRow();
      row.insertCell().textContent = 'Package ' + n;
      row.insertCell().textContent = 'Item ' + n;
    }
    document.body.prepend(pane);
  });
  try {
    const start = await read();
    const { domRange, indexed, renderedRows } = start.coverage;
    assert.deepEqual([domRange.first, domRange.last, indexed, renderedRows, start.rowCount], [3, 214, false, 212, undefined]);
    assert.equal(start.rows[0].index, 3);
    assert.equal(start.spans[0].row, 3);
    await root.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const end = await read();
    assert.equal(end.rows.at(-1).index, 214);
    assert.deepEqual(end.coverage.domRange, domRange);
    await root.locator('tbody tr').last().evaluate(el => { el.cells[1].firstChild.data = 'Recycled'; });
    assert.notEqual((await read()).coverage.domRange.revision, domRange.revision);

    const table = root.locator('table');
    const original = await table.evaluateHandle(el => el.cloneNode(true));
    for (const patch of [
      el => el.setAttribute('aria-rowcount', '500'),
      el => el.tBodies[0].rows[1].setAttribute('aria-rowindex', '30'),
      el => el.setAttribute('role', 'grid'),
      el => { el.tBodies[0].style.transform = 'translateY(4px)'; },
      el => { el.tBodies[0].rows[0].style.height = '500px'; },
      el => {
        const row = el.tBodies[0].rows[0];
        row.hidden = true;
        row.cells[0].textContent = 'Data';
      },
      el => {
        const rows = el.tBodies[0].rows;
        rows[4].after(rows[0].cloneNode(true));
      },
    ]) {
      await table.evaluate((el, clean) => el.replaceWith(clean.cloneNode(true)), original);
      await table.evaluate(patch);
      assert.equal((await read()).coverage.domRange, undefined, String(patch));
    }
    await original.dispose();
    console.log('PASS stable native table rows, sizing rows, virtual spacers and recycled row invalidation');
  } finally {
    await root.evaluate(el => el.remove());
  }
}
