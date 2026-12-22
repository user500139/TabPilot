import assert from 'node:assert/strict';

export async function checkReadingActions({ p, worker, invoke, ok, rejected }) {
  const tab = await p.context().newPage();
  try {
    const url = new URL('/reading', p.url()).href;
    await tab.goto(url);
    const binding = await worker.evaluate(async url =>
      api.bindTab((await chrome.tabs.query({ url, active: true }))[0].id), url);
    const observe = () => ok(invoke('observe', binding));
    const execute = (name, args, ...rest) => ok(invoke('execute', binding, name, args, ...rest));
    const set = async html => {
      await tab.evaluate(html => { document.body.innerHTML = html; window.scrollTo(0, 0); }, html);
      return observe();
    };
    const selected = () => tab.locator('select').evaluate(el => Array.from(el.selectedOptions, o => o.label));
    const select = async value => execute('dom_select', { ref: (await observe()).controls[0].ref, value });
    const options = async (mode, ...indexes) =>
      execute('dom_select_options', { ref: (await observe()).controls[0].ref, mode, indexes });
    const field = (await set('<input aria-label="Memo" value="draft">')).controls[0];
    const replacement = { ref: field.ref, mode: 'replace', value: 'older task' };
    await ok(invoke('prepareAction', binding, 'dom_fill', replacement));
    await tab.locator('input').fill('x'.repeat(350) + 'Loading');
    await rejected(invoke('execute', binding, 'dom_fill', replacement), 'edit_blocked');
    assert.equal(await tab.locator('input').inputValue(), 'x'.repeat(350) + 'Loading');
    // Internal reads (for example during a scan) must not make an earlier
    // command valid against a newly edited draft.
    await observe();
    await rejected(invoke('execute', binding, 'dom_fill', replacement), 'edit_blocked');
    assert.equal(await tab.locator('input').inputValue(), 'x'.repeat(350) + 'Loading');
    const absence = await execute('dom_wait', { condition: 'textGone', subject: '', expected: 'Loading', timeoutMs: 0 });
    assert.equal(absence.data.status, 'timed_out');
    assert.match(absence.summary, /截断/);
    const updated = (await observe()).controls[0];
    assert.notEqual(updated.ref, field.ref);
    const reread = await execute('dom_read', { kind: 'value', source: updated.ref, offset: 320 });
    assert.match(reread.data.text, /Loading$/);
    const filled = await execute('dom_fill', { ref: updated.ref, mode: 'replace', value: 'confirmed' });
    assert.equal(filled.data.verified, true);
    const checked = (await observe()).controls[0];
    assert.equal(checked.ref, updated.ref);
    assert.equal(checked.value, 'confirmed');
    const area = (await set('<textarea aria-label="Memo">draft</textarea>')).controls[0];
    await tab.locator('textarea').fill('user edit');
    await observe();
    await rejected(invoke('prepareAction', binding, 'dom_fill', { ...replacement, ref: area.ref }), 'edit_blocked');
    assert.equal(await tab.locator('textarea').inputValue(), 'user edit');
    await set('<select><option>Choose</option><option value="z">North</option><option value="z">South</option></select>');
    await select('South');
    assert.deepEqual(await selected(), ['South']);
    const ref = (await observe()).controls[0].ref;
    await rejected(invoke('execute', binding, 'dom_select', { ref, value: 'z' }), 'needs_observation');
    await options('replace', '1');
    assert.deepEqual(await selected(), ['North']);
    await set('<select multiple><option selected>A</option><option>B</option><optgroup disabled><option>C</option></optgroup></select>');
    await select('B');
    assert.deepEqual(await selected(), ['A', 'B']);
    await options('remove', '0');
    assert.deepEqual(await selected(), ['B']);
    await options('replace');
    assert.deepEqual(await selected(), []);
    await rejected(invoke('execute', binding, 'dom_select', { ref: (await observe()).controls[0].ref, value: 'C' }), 'needs_observation');
    const sel = (await set('<select>' + Array.from({length:65}, (_, i) => '<option>Opt'+i+'</option>').join('')+'</select>')).controls[0];
    assert.equal(sel.truncated, true);
    const read = async (kind, source = '', offset = 0) => (await execute('dom_read', { kind, source, offset })).data;
    const tail = await read('options', sel.ref, 60);
    assert.equal(tail.options.at(-1).label, 'Opt64');
    await execute('dom_select_options', { ref: sel.ref, mode: 'replace', indexes: ['64'] });
    assert.deepEqual(await selected(), ['Opt64']);
    await observe();
    await tab.evaluate(() => { document.querySelector('option').textContent = 'Changed'; });
    await rejected(invoke('execute', binding, 'dom_select_options', { ref: sel.ref, mode: 'replace', indexes: ['0'] }), 'needs_observation');

    const long = await set('<p style="width:500px;font:12px monospace;overflow-wrap:anywhere">' + 'x'.repeat(560) +
      'TXT_END</p><textarea>'+'t'.repeat(4360)+'VAL_END</textarea><input type=password value="private-test-long">');
    assert.ok(long.truncated && long.textTruncated && long.controls[0].truncated);
    assert.equal(long.controls[0].valueLength, 4367);
    assert.match((await read('page')).text, /TXT_END/);
    const first = await read('value', long.controls[0].ref);
    const end = await read('value', long.controls[0].ref, first.nextOffset);
    assert.equal((first.text + end.text).length, 4367);
    assert.match(end.text, /VAL_END/);
    assert.equal(end.nextOffset, null);
    await rejected(invoke('execute', binding, 'dom_read', { kind:'value', source:long.controls[1].ref, offset:0 }), 'privacy');
    const find = async (query, role, offset = 0) => (await execute('dom_find', { query, role, offset })).data;
    assert.equal((await find('private-test-long', '')).total, 0);
    const hit = (await find('TXT_END', 'content')).matches[0];
    assert.equal((await read('match', hit.match, 560)).text, 'TXT_END');

    await set(Array.from({length:120}, (_, i) => '<button>Item'+(i+1)+'</button>').join('')+
      '<div style="height:1800px"></div><button>Last</button>');
    const page4 = await find('Item','button',90);
    assert.equal(page4.total,120);
    assert.equal(page4.matches.at(-1).ref, undefined);
    await execute('dom_reveal', {match:page4.matches.at(-1).match});
    assert.equal((await observe()).controls[0].label, 'Item120');
    const last = (await find('Last','button')).matches[0];
    assert.equal(last.inViewport, false);
    await execute('dom_reveal', {match:last.match});
    assert.equal((await observe()).controls[0].label, 'Last');
    await tab.evaluate(() => { document.querySelector('button:last-child').textContent='Recycled'; });
    await rejected(invoke('execute', binding, 'dom_reveal', {match:last.match}), 'needs_observation');

    const privatePage = await set('<section data-private><button aria-label="label-not-public">Hidden</button></section>');
    assert.doesNotMatch(JSON.stringify(privatePage), /label-not-public/);
    assert.equal((await find('label-not-public','button')).total, 0);
    await set('<pre style="height:80px;overflow:auto">' + 'log entry\n'.repeat(250) + 'End of output</pre>');
    const line = (await find('End of output','content')).matches[0];
    assert.equal(line.inViewport,false);
    assert.equal((await execute('dom_reveal', {match:line.match})).data.inViewport,true);
    assert.match((await observe()).text,/End of output/);
    const reset = (await set('<input aria-label="Name" oninput="this.value=\'\'">')).controls[0];
    await rejected(invoke('execute', binding, 'dom_fill', { ref:reset.ref, value:'Alice', mode:'replace' }), 'edit_unverified');
    await set('<label><input type="checkbox">Ready</label>');
    await tab.evaluate(() => setTimeout(() => { document.querySelector('input').checked = true; }, 100));
    const wait = (condition,subject,expected) => execute('dom_wait',{condition,subject,expected,timeoutMs:1200});
    assert.equal((await wait('checked','Ready','')).data.status,'matched');
    await set('<dialog open>Approval</dialog><section aria-busy="true">Loading</section>');
    assert.equal((await wait('dialogOpen','','')).data.status,'matched');
    await tab.evaluate(() => {
      document.querySelector('dialog').close();
      document.querySelector('section').removeAttribute('aria-busy');
    });
    assert.equal((await wait('dialogClosed','','')).data.status,'matched');
    assert.equal((await wait('idle','','')).data.status,'matched');
    const upload = (await set('<input type=file aria-label="选择附件">')).controls[0];
    const up = {ref:upload.ref};
    const approve = await ok(invoke('prepareAction', binding, 'dom_upload', up));
    assert.ok(approve.confirmation && approve.submissionKeyMaterial);
    await rejected(invoke('execute', binding, 'dom_upload', up, approve.confirmation), 'permission');
    const file = { name:'example.txt', type:'text/plain', data:btoa('fixture body') };
    await rejected(invoke('prepareAction', binding, 'dom_upload', {...up,attachments:[file]}), 'error');
    const receipt = await execute('dom_upload', up, approve.confirmation, undefined, undefined, [file]);
    assert.ok(!JSON.stringify(receipt).includes('fixture body'));
    assert.equal(await tab.evaluate(() => document.querySelector('input').files[0].text()), 'fixture body');

    await tab.evaluate(() => history.replaceState({}, '', '/item'));
    assert.deepEqual((await observe()).history, { back: false, forward: false });
    await rejected(invoke('prepareAction', binding, 'dom_history', { direction: 'back' }), 'history_unavailable');
    assert.equal(tab.url(), new URL('/item', url).href);
    await tab.evaluate(url => {
      history.replaceState({}, '', url);
      history.pushState({}, '', '#/settings');
    }, url);
    assert.deepEqual((await observe()).history, { back: true, forward: false });
    await execute('dom_history',{direction:'back'});
    assert.equal(tab.url(),url);
    assert.deepEqual((await observe()).history, { back: false, forward: true });
    await execute('dom_history',{direction:'forward'});
    assert.equal(tab.url(),url+'#/settings');
    await execute('dom_history',{direction:'reload'});
    assert.ok(await tab.locator('#form').count());
    await tab.evaluate(() => {
      window.scrollTo(0, 0);
      document.body.innerHTML = '<input value="kept"><a href="/topic/detail" target="_blank" rel="noopener">Open child</a>';
    });
    const child = p.context().waitForEvent('page');
    child.catch(() => {});
    const returned = await worker.evaluate(async tabId => {
      const parent = await api.bindTab(tabId);
      const page = await api.observe(parent);
      const ref = page.controls.find(c => c.role === 'link')?.ref;
      if (!ref) throw Error(JSON.stringify(page));
      const chat = await historyStore.createConversation('Return to listing');
      const task = await historyStore.startRun(chat.id, 'Inspect the detail and go back to the listing');
      await historyStore.updateRun(task.id, {tabId});
      let round = 0;
      const run = new PiTurn(task, parent, { request: async () => {
        if (++round === 1) return {name:'dom_click',id:'open-child',args:{
          ref,externalEffect:false,confirmBeforeAction:false,waitForText:['consumer-popup'],
        }};
        if (round === 2) return {name:'dom_history',id:'return-to-parent',args:{direction:'return',waitForText:[]}};
        return {text:'Returned'};
      }}, () => {});
      await run.drive();
      return {target:run.target,actions:await historyStore.listActions(task.id)};
    },binding.tabId);
    assert.deepEqual(returned.actions.map(a => a.status),['succeeded','succeeded'],JSON.stringify(returned));
    assert.equal(returned.target.tabId,binding.tabId);
    assert.equal(await tab.locator('input').inputValue(),'kept');
    await (await child).close();
    console.log('Reading, selection, waiting, upload, history and parent-tab return fixtures passed.');
  } finally {
    await tab.close();
    await p.bringToFront();
  }
}
