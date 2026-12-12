import assert from 'node:assert/strict';

// A fixed column can be a second table. Both tables contain the same actions,
// but only the copy in the pinned column can receive clicks.
export async function checkTableActions({ p, binding, invoke, ok, rejected }) {
  const actions = '<span class="detail">详情</span> <button type="button">更多</button>';
  const markup = `
    <style>
      #table-check table { border-collapse:collapse }
      #table-check tr { height:40px }
      #table-check .detail { cursor:pointer }
      #table-check .fixed { position:absolute; top:0; right:0; background:white }
      #table-check .split { position:relative; width:420px }
      #table-check .scroll { overflow:auto }
      #table-check .scroll table { width:100% }
    </style>
    <table>
      <tr><td>Maple</td><td>${actions}</td></tr>
      <tr><td>Cedar</td><td>${actions}</td></tr>
    </table>
    <div style="display:flex; gap:40px">
      <div class="split">
        <div class="scroll"><table>
          <tr data-row-key="1"><td>Orion</td><td style="visibility:hidden">${actions}</td></tr>
          <tr data-row-key="2"><td>Vega</td><td style="visibility:hidden">${actions}</td></tr>
        </table></div>
        <div class="fixed"><table>
          <tr data-row-key="1"><td>${actions}</td></tr>
          <tr data-row-key="2"><td>${actions}</td></tr>
        </table></div>
      </div>
      <table><tr><td>Unrelated-A</td></tr><tr><td>Unrelated-B</td></tr></table>
    </div>`;
  await p.evaluate(html => {
    const root = document.createElement('fieldset');
    root.id = 'table-check';
    root.innerHTML = html;
    root.addEventListener('click', e => {
      if (e.target.matches('.fixed .detail'))
        root.dataset.opened = e.target.closest('tr').dataset.rowKey;
    });
    document.body.prepend(root);
  }, markup);

  const root = p.locator('#table-check');
  const observe = async () => {
    const { controls } = await ok(invoke('observe', binding));
    const details = controls.filter(c => c.label === '详情');
    assert.equal(details.length, 4, 'hidden copies must not be offered');
    for (const c of details) {
      assert.equal(c.role, 'clickable');
      assert.doesNotMatch(c.rowHint ?? '', /Unrelated/);
    }
    return details;
  };
  const prepare = ref => invoke('prepareAction', binding, 'dom_click', { ref });
  const byRow = (controls, name) => {
    const matches = controls.filter(c => c.rowHint?.includes(name));
    assert.equal(matches.length, 1, `Expected one action for ${name}: ${JSON.stringify(controls)}`);
    return matches[0].ref;
  };
  const buttons = root.locator('.fixed .detail');
  try {
    const keyed = await observe();
    for (const name of ['Maple', 'Cedar', 'Orion']) byRow(keyed, name);
    const ref = byRow(keyed, 'Vega');
    const { confirmation } = await ok(prepare(ref));
    await ok(invoke('execute', binding, 'dom_click', { ref }, confirmation));
    assert.equal(await root.getAttribute('data-opened'), '2');

    // A partial rerender can update the data before it updates the fixed column.
    await root.locator('.scroll tr').last().evaluate(row => row.dataset.rowKey = '3');
    await rejected(prepare(ref), 'needs_observation');
    assert.ok(!(await observe()).some(c => c.rowHint?.includes('Vega')));

    // With no row key, sort only the data rows and reuse the same action nodes.
    await root.locator('[data-row-key]').evaluateAll(rows => rows.forEach(row => delete row.dataset.rowKey));
    const aligned = byRow(await observe(), 'Vega');
    assert.equal(aligned, await buttons.last().getAttribute('data-tabpilot-ref'));
    await root.locator('.scroll tbody').evaluate(body => body.prepend(body.lastElementChild));
    await rejected(prepare(aligned), 'needs_observation');
    const sorted = byRow(await observe(), 'Vega');
    assert.equal(sorted, await buttons.first().getAttribute('data-tabpilot-ref'));

    // Half-row drift gives the first action two equally plausible neighbours.
    await root.locator('.fixed').evaluate(el => el.style.top = '20px');
    await rejected(prepare(sorted), 'needs_observation');
    const drifted = await observe();
    const first = await buttons.first().getAttribute('data-tabpilot-ref');
    assert.doesNotMatch(drifted.find(c => c.ref === first)?.rowHint ?? '', /Vega|Orion/);

    // Reused, unkeyed rows can share two leading columns. Only the third cell
    // identifies the record, and its full name is longer than the displayed hint.
    await root.locator('.fixed').evaluate(el => el.style.top = '0px');
    await root.locator('.scroll tr').evaluateAll(rows => rows.forEach((row, i) => {
      const name = document.createElement('span');
      name.style.cssText = 'cursor:pointer;display:block;width:160px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      name.textContent = (i ? 'Falcon' : 'Merlin') + '_' + 'x'.repeat(360) + '_old';
      row.cells[0].replaceChildren(name);
      row.insertCell(0).textContent = 'Ready';
      row.insertCell(0).textContent = 'Group';
    }));
    const longNames = await observe();
    const merlin = byRow(longNames, 'Merlin');
    const falcon = byRow(longNames, 'Falcon');
    const hint = longNames.find(c => c.ref === merlin).rowHint;
    assert.ok(hint.length <= 160 && !hint.includes('_old'));
    assert.equal(merlin, await buttons.first().getAttribute('data-tabpilot-ref'));
    await ok(prepare(merlin));
    await root.locator('.scroll tr').first().locator('td:nth-child(3) span').evaluate(el => {
      el.textContent = el.textContent.replace(/_old$/, '_new');
    });
    await rejected(prepare(merlin), 'needs_observation');
    await ok(prepare(falcon));
    const refreshed = await observe();
    assert.notEqual(byRow(refreshed, 'Merlin'), merlin);
    assert.equal(byRow(refreshed, 'Falcon'), falcon);
  } finally {
    await root.evaluate(el => el.remove());
  }
}
