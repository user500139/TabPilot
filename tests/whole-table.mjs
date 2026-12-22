import assert from 'node:assert/strict';

// This is the scanner's private observe option. dom_observe must keep its
// original viewport, handles and table positions, including after a full read.
export async function checkWholeTable({ p, worker, invoke, ok }) {
  const tab = await p.context().newPage();
  try {
    const url = new URL('/whole-table', p.url()).href;
    await tab.goto(url);
    const binding = await worker.evaluate(async url =>
      api.bindTab((await chrome.tabs.query({ url, active: true }))[0].id), url);
    const read = source => ok(invoke('observe', binding, source));
    await tab.evaluate(() => {
      const sibling = label => '<table aria-label="' + label + '"><tr><th>Item</th></tr><tr><td>A</td></tr></table>';
      document.body.innerHTML = sibling('Before') + `
        <style>
          #scroller { height:145px; width:500px; overflow:auto }
          #orders { table-layout:fixed; width:880px; border-spacing:0 }
          #orders td { padding:0; white-space:nowrap; overflow:hidden }
          #orders .item { height:32px }
        </style>
        <div id="scroller"><div id="holder">
          <table id="orders" aria-label="Orders">
            <thead><tr><th>Group</th><th aria-sort="descending">Number</th><th>API Key</th>
              <th>Item</th><th>Detail</th><th>City</th><th>Area</th><th>Result</th></tr></thead>
            <tbody><tr aria-hidden="true"><td colspan="8"></td></tr></tbody>
          </table>
        </div></div>` + sibling('After');
      const body = document.querySelector('#orders tbody');
      for (let i = 0; i < 250; i++) {
        const row = body.insertRow();
        row.className = 'item';
        if (i % 5 === 0) {
          const cell = row.insertCell();
          cell.rowSpan = 5;
          cell.textContent = 'Group ' + i;
        }
        row.insertCell().innerHTML = '<button>Entry ' + i + '</button>';
        row.insertCell().textContent = 'credential-private-' + i;
        const item = row.insertCell();
        item.textContent = 'Item ' + i;
        if (i === 137) item.colSpan = 2;
        else row.insertCell().textContent = 'Detail ' + i;
        row.insertCell().innerHTML = 'City ' + i + '<span hidden>hidden-note</span>';
        row.insertCell().textContent = 'Area ' + i;
        row.insertCell().textContent = 'Result ' + i + '字'.repeat(140);
      }
    });

    const pane = tab.locator('#scroller');
    const before = await read();
    assert.deepEqual(before.tables.map(t => t.label), ['Before', 'Orders', 'After']);
    assert.deepEqual(before.tables[1].sort, [{ column: 2, direction: 'descending' }]);
    assert.equal(before.tables[0].sort, undefined);
    assert.ok(before.tables[1].rows.length > 0 && before.tables[1].rows.length < 10);
    assert.equal(before.tables[1].coverage.wholeTable, undefined);
    const scan = await read(2);
    const whole = scan.tables[1];
    assert.deepEqual(whole.coverage.domRange, before.tables[1].coverage.domRange);
    assert.equal(whole.coverage.wholeTable, true);
    assert.equal(whole.coverage.scope, 'rendered');
    assert.equal(whole.truncated, false);
    assert.deepEqual(whole.rows.map(row => row.index), Array.from({ length: 250 }, (_, i) => 3 + i));
    assert.deepEqual(whole.rows.slice(0, before.tables[1].rows.length), before.tables[1].rows);
    assert.deepEqual(whole.rows[137].cells.slice(0, 5),
      ['Group 135', 'Entry 137', '[已隐藏]', 'Item 137', 'Item 137']);
    assert.ok(whole.spans.some(s => s.row === 138 && s.column === 1 && s.rowSpan === 5));
    assert.ok(whole.spans.some(s => s.row === 140 && s.column === 4 && s.colSpan === 2));
    assert.equal(whole.rows.at(-1).refs, undefined);
    assert.doesNotMatch(JSON.stringify(scan), /credential-private-|hidden-note/);
    assert.deepEqual({ ...scan, tables: [scan.tables[0], before.tables[1], scan.tables[2]] }, before);
    assert.deepEqual(await read(), before);
    assert.deepEqual((await ok(invoke('execute', binding, 'dom_observe', {}))).data, before);
    await pane.evaluate(el => { el.scrollTop = 3210; });
    const moved = await read();
    const again = (await read(2)).tables[1];
    assert.equal(again.rows.length, 250);
    assert.equal(again.rows[0].refs, undefined);
    for (const row of moved.tables[1].rows) assert.deepEqual(again.rows[row.index - 3], row);
    assert.deepEqual(await read(), moved);
    assert.equal(await pane.evaluate(el => el.scrollTop), 3210);
    await pane.evaluate(el => { el.scrollTop = 0; });

    const table = tab.locator('#orders');
    const original = await table.evaluateHandle(el => el.cloneNode(true));
    for (const change of [
      el => el.setAttribute('aria-rowcount', '500'),
      el => el.setAttribute('aria-colcount', '12'),
      el => el.setAttribute('aria-busy', 'true'),
      el => el.setAttribute('role', 'grid'),
      el => { el.tBodies[0].style.transform = 'translateY(12px)'; },
      el => { el.parentElement.style.height = '24000px'; },
      el => { el.parentElement.className = 'virtual-holder'; },
      el => { el.tBodies[0].rows[0].style.height = '600px'; },
      el => { el.rows[200].cells[2].hidden = true; },
      el => { el.rows[200].cells[2].setAttribute('data-private', ''); },
      el => { el.rows[200].cells[2].textContent = 'x'.repeat(401); },
      el => { el.rows[220].dataset.loading = 'true'; },
      el => { for (const row of [...el.rows].slice(20)) row.cells[row.cells.length - 2].textContent = '字'.repeat(390); },
      el => { for (let i = 0; i < 260; i++) el.tBodies[0].append(el.rows[3].cloneNode(true)); },
    ]) {
      await table.evaluate((el, clean) => el.replaceWith(clean.cloneNode(true)), original);
      await tab.locator('#holder').evaluate(el => { el.removeAttribute('style'); el.className = ''; });
      await table.evaluate(change);
      const windowed = await read();
      assert.deepEqual(await read(2), windowed, String(change));
    }
    await original.dispose();

    await tab.evaluate(async () => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'width:450px;height:180px';
      const loaded = new Promise(resolve => { frame.onload = resolve; });
      frame.srcdoc = '<div id="container"></div>';
      document.body.replaceChildren(frame);
      await loaded;
      const root = frame.contentDocument.querySelector('#container').attachShadow({ mode: 'open' });
      root.innerHTML = '<table><tr><th aria-sort="ascending">Nested</th></tr>' +
        Array.from({ length: 35 }, (_, i) => '<tr><td>Nested ' + i + '</td></tr>').join('') + '</table>';
    });
    const nested = await read();
    assert.ok(nested.tables[0].rows.length < 35);
    const all = (await read(1)).tables[0];
    assert.equal(all.coverage.wholeTable, true);
    assert.deepEqual(all.sort, [{ column: 1, direction: 'ascending' }]);
    assert.equal(all.rows.at(-1).cells[0], 'Nested 34');
    assert.deepEqual(await read(), nested);
    console.log('PASS scanner-only native tables, merged rows, masked cells, nested frame and viewport fallbacks');
  } finally {
    await tab.close();
    await p.bringToFront();
  }
}
