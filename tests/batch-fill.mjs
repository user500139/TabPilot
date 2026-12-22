import assert from 'node:assert/strict';

// Pi uses a loopback bridge and a scripted model. Obtain refs from the
// observation actually supplied by the Chromium adapter through Pi.
async function form(tab, scenario) {
  await tab.evaluate(scenario => {
    document.body.innerHTML = `
      <form>
        <input id="project" aria-label="项目">
        <textarea id="note" aria-label="备注"></textarea>
        <select id="region" aria-label="地区">
          <option value="bj">北京</option><option value="sh">上海</option>
        </select>
        <input id="other" aria-label="保留字段" value="保留原始草稿">
        <button type="submit">提交</button>
        <output></output>
      </form>`;
    window.scrollTo(0, 0);
    const form = document.querySelector('form');
    const project = form.querySelector('#project');
    const note = form.querySelector('#note');
    const region = form.querySelector('#region');
    window.events = { writes: [], clicks: 0, submits: 0 };
    form.addEventListener('submit', event => { event.preventDefault(); window.events.submits++; });
    form.querySelector('button').onclick = () => window.events.clicks++;
    form.addEventListener('input', event => window.events.writes.push(event.target.id));
    if (scenario === 'feedback') region.onchange = () => { form.querySelector('output').textContent = '该地区需要补充说明'; };
    if (scenario === 'linked') project.oninput = () => { note.value = '页面联动生成的草稿'; };
    if (scenario === 'reset') note.oninput = () => { note.value = '页面拒绝了备注'; };
    if (scenario === 'last') region.onchange = () => { project.value = '页面回改了项目'; };
  }, scenario);
}

async function state(tab) {
  return tab.evaluate(() => ({
    ...window.events,
    values: Array.from(document.querySelectorAll('input,textarea,select'), element => element.value),
  }));
}

export async function checkBatchFill({ p, worker, invoke, ok }) {
  const tab = await p.context().newPage();
  try {
    const url = new URL('/batch-fill', p.url()).href;
    await tab.goto(url);
    const expected = '项目甲', note = '第一行\n第二行';
    for (const [scenario, writes, values] of [
      ['ok', ['project', 'note', 'region'], [expected, note, 'sh']],
      ['feedback', ['project', 'note', 'region'], [expected, note, 'sh']],
      ['draft', [], ['', '用户新写的草稿', 'bj']],
      ['linked', ['project'], [expected, '页面联动生成的草稿', 'bj']],
      ['reset', ['project', 'note'], [expected, '页面拒绝了备注', 'bj']],
      ['last', ['project', 'note', 'region'], ['页面回改了项目', note, 'sh']],
    ]) {
      await form(tab, scenario);
      const result = await runScenario(worker, url, scenario);
      const detail = scenario + ' ' + JSON.stringify(result);
      assert.deepEqual(await state(tab), {
        writes, clicks: 0, submits: 0, values: [...values, '保留原始草稿'],
      }, detail);
      assert.deepEqual(result.actions.map(action => action.tool), ['dom_observe', 'dom_fill_batch'], detail);
      assert.doesNotMatch(JSON.stringify(result.actions), /第一行|第二行|保留原始草稿|用户新写的草稿/);
      verifyOutcome(scenario, result, detail);
    }
    await checkPreflight(tab, worker, invoke, ok);
    console.log('Batch fill fixtures passed for three native fields, preflight conflict, linked edits and partial failures.');
  } finally {
    await tab.close();
    await p.bringToFront();
  }
}

async function checkPreflight(tab, worker, invoke, ok) {
  const binding = await worker.evaluate(async url =>
    api.bindTab((await chrome.tabs.query({ url, active: true }))[0].id), tab.url());
  const observe = () => ok(invoke('observe', binding));
  const prepare = fields => invoke('prepareAction', binding, 'dom_fill_batch', { fields });
  await form(tab, 'preflight');
  const [project, note, region] = (await observe()).controls;
  const first = { ref: project.ref, value: '项目甲' };
  const fields = [first, { ref: note.ref, value: '备注内容' }, { ref: region.ref, value: 'sh' }];
  for (const invalid of [[first], [first, first], [first, { ref: region.ref, value: '不存在' }],
    [first, { ref: note.ref, value: '示例', mode: 'append' }]]) {
    assert.ok((await prepare(invalid)).error, 'An invalid batch passed preflight');
  }
  assert.equal((await ok(prepare(fields))).confirmation, null);
  await tab.locator('#note').evaluate(note => { note.value = '预检后的新草稿'; });
  const changed = await invoke('execute', binding, 'dom_fill_batch', { fields });
  assert.equal(changed.error, 'edit_blocked', JSON.stringify(changed));
  assert.deepEqual(await state(tab), {
    writes: [], clicks: 0, submits: 0, values: ['', '预检后的新草稿', 'bj', '保留原始草稿'],
  });

  // Old handles may survive a private refresh or a range read. Selecting
  // another option with the same submitted value still changes the draft.
  await form(tab, 'stale-select');
  await tab.locator('#region').evaluate(el => el.add(new Option('北京新区', 'bj')));
  const [a, , b] = (await observe()).controls;
  const select = [{ ref: a.ref, value: '项目乙' }, { ref: b.ref, value: 'sh' }];
  await tab.locator('#region').evaluate(el => { el.selectedIndex = 2; });
  await ok(invoke('execute', binding, 'dom_read', { kind: 'options', source: b.ref, offset: 0 }));
  assert.equal((await prepare(select)).error, 'edit_blocked');
  assert.notEqual((await observe()).controls[2].ref, b.ref);
  assert.equal((await prepare(select)).error, 'edit_blocked');
  assert.equal(await tab.locator('#region').evaluate(el => el.selectedIndex), 2);
  assert.equal(await tab.locator('#project').inputValue(), '');

  await form(tab, 'partial-number');
  await tab.locator('#note').evaluate(el => { el.outerHTML = '<input type="number" id="qty">'; });
  const [projectField, qty] = (await observe()).controls;
  await tab.locator('#qty').pressSequentially('1e');
  assert.ok(await tab.locator('#qty').evaluate(el => !el.value && el.validity.badInput));
  assert.equal((await prepare([{ ref: projectField.ref, value: '项目丙' }, { ref: qty.ref, value: '8' }])).error,
    'edit_blocked');
  assert.equal(await tab.locator('#project').inputValue(), '');
  assert.ok(await tab.locator('#qty').evaluate(el => el.validity.badInput));

  for (const html of [
    '<input type="password">', '<input type="file">', '<input data-private>',
    '<button>发送</button>', '<div contenteditable="true" role="textbox">草稿</div>',
    '<select multiple><option>示例</option></select>',
  ]) {
    await form(tab, 'unsupported');
    await tab.locator('#note').evaluate((note, html) => { note.outerHTML = html; }, html);
    const [field, unsupported] = (await observe()).controls;
    assert.equal(field.label, '项目');
    assert.notEqual(unsupported.label, '地区', 'Missing unsupported control ' + html);
    const denied = await prepare([{ ref: field.ref, value: '第一项' }, { ref: unsupported.ref, value: '示例' }]);
    assert.ok(denied.error, 'Unsafe batch passed preflight ' + html);
    assert.equal(await tab.locator('#project').inputValue(), '');
    assert.deepEqual(await tab.evaluate(() => window.events), { writes: [], submits: 0, clicks: 0 });
  }

  await tab.evaluate(() => {
    document.body.innerHTML = Array.from({ length: 21 }, (_, i) =>
      '<input aria-label="项目' + i + '" style="width:90px" value="' + (i ? '' : '已填') + '">').join('');
    window.edits = [];
    document.body.oninput = event => window.edits.push(event.target.value);
  });
  const makeFields = async () => (await observe()).controls.map(({ ref }, i) => ({ ref, value: i ? '值' + i : '已填' }));
  const all = await makeFields();
  assert.equal(all.length, 21);
  assert.ok((await prepare(all)).error, '21 fields exceed the limit');
  const fill = fields => ok(invoke('execute', binding, 'dom_fill_batch', { fields }));
  const mixed = (await fill(all.slice(0, 20))).data;
  assert.equal(mixed.dispatched, true);
  assert.deepEqual(mixed.fields, all.slice(0, 20).map(({ ref }, i) => ({ ref, dispatched: i > 0, verified: true })));
  const repeated = (await fill((await makeFields()).slice(0, 20))).data;
  assert.equal(repeated.dispatched, false);
  assert.ok(repeated.fields.every(f => f.verified && !f.dispatched));
  assert.deepEqual(await tab.evaluate(() => window.edits), all.slice(1, 20).map(f => f.value));
  assert.equal(await tab.locator('input').last().inputValue(), '');
}

async function runScenario(worker, url, scenario) {
  return worker.evaluate(async ({ url, scenario }) => {
    const [{ id: tabId }] = await chrome.tabs.query({ url, active: true });
    const binding = await api.bindTab(tabId);
    const chat = await historyStore.createConversation('批量填写 ' + scenario);
    const task = await historyStore.startRun(chat.id, '只填项目、备注、地区，保留其他字段，不要提交');
    await historyStore.updateRun(task.id, { tabId });
    let modelCalls = 0, receipt, args;
    const native = { request: async (_method, { input, tools }) => {
      if (++modelCalls === 1) return { name: 'dom_observe', id: 'view', args: {} };
      const last = JSON.parse(input.findLast(m => m.role === 'toolResult').content);
      if (modelCalls === 2) {
        for (const name of ['dom_fill', 'dom_select', 'dom_fill_batch']) {
          if (!tools.some(tool => tool.name === name)) throw Error('Unavailable tool ' + name);
        }
        const ref = label => last.page.controls.find(c => c.label === label).ref;
        if (scenario === 'draft') {
          // The model has already seen the old draft. Another edit arrives
          // before the tool returns to Pi, without changing the element.
          await chrome.scripting.executeScript({
            target: { tabId }, world: 'MAIN',
            func: () => { document.querySelector('#note').value = '用户新写的草稿'; },
          });
        }
        args = {
          fields: [
            { ref: ref('项目'), value: '项目甲' },
            { ref: ref('备注'), value: '第一行\n第二行' },
            { ref: ref('地区'), value: '上海' },
          ],
          waitForText: [],
        };
        return { name: 'dom_fill_batch', id: 'batch', args };
      }
      if (modelCalls === 3) {
        receipt = last;
        // If Pi ever asks for a decision after a conflict, a scripted model
        // would retry with stale refs. The dispatcher must stop before this.
        if (!last.data?.action?.verified) return { name: 'dom_fill_batch', id: 'retry', args };
      }
      return { text: '已核对表单' };
    }};
    const turn = new PiTurn(task, binding, native, () => {});
    await turn.drive();
    const { status, detail } = await historyStore.getRun(task.id);
    return {
      status, detail, modelCalls, receipt, refs: args?.fields.map(field => field.ref),
      actions: await historyStore.listActions(task.id),
      recorded: (await historyStore.observation(task.id, 'batch'))?.controls.map(c => c.ref),
    };
  }, { url, scenario });
}

function verifyOutcome(scenario, result, detail) {
  const batch = result.actions[1];
  if (scenario === 'ok' || scenario === 'feedback') {
    assert.equal(result.status, 'completed', detail);
    assert.equal(result.modelCalls, 3, detail);
    assert.equal(batch.status, 'succeeded', detail);
    const { data, page, pageOmitted } = result.receipt;
    assert.equal(data.observationId, 2, detail);
    assert.equal(data.action.dispatched, true, detail);
    assert.equal(data.action.verified, true, detail);
    assert.deepEqual(data.action.fields, result.refs.map(ref => ({ ref, verified: true, dispatched: true })), detail);
    assert.ok(result.refs.every(ref => result.recorded?.includes(ref)), detail);
    if (scenario === 'ok') assert.ok(pageOmitted || data.fieldOnly, detail);
    if (scenario === 'feedback') assert.match(page?.text ?? '', /该地区需要补充说明/, detail);
    if (pageOmitted) {
      assert.equal(page, undefined, detail);
      assert.doesNotMatch(JSON.stringify(result.receipt), /第一行|第二行|保留原始草稿/);
    }
  } else {
    assert.equal(result.status, 'paused', detail);
    assert.equal(result.modelCalls, 2, detail);
    assert.equal(batch.status, scenario === 'draft' ? 'failed' : 'unknown', detail);
    assert.equal(batch.result.code, scenario === 'draft' ? 'edit_blocked' : 'edit_unverified', detail);
  }
}
