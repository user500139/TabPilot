import assert from 'node:assert/strict';

// Two independent tables, one scrollable body and a semantic pager. Exercise
// the real extension, per-step preflights and browser-session checkpoints.
export async function checkListScan(fixture) {
  await checkPaging(fixture, false);
  await checkPaging(fixture, true);
  await checkPagerScope(fixture);
  await checkGroupedScan(fixture);
  await checkScrollThenPage(fixture, false);
  await checkScrollThenPage(fixture, true);
}

export async function scanPages(worker, binding, source, plan) {
  return worker.evaluate(async ({ binding, source, plan }) => {
    const conversation = await historyStore.createConversation('分页核对');
    const task = await historyStore.startRun(conversation.id, '逐页核对数量大于二的批次');
    await historyStore.updateRun(task.id, { tabId: binding.tabId });
    const replies = [];
    const run = new PiTurn(task, binding, {
      request: async (method, params) => {
        if (method !== 'fixture.sample') throw Error(method);
        const last = params.input.findLast(item => item.role === 'toolResult');
        if (last) replies.push(JSON.parse(last.content));
        const data = replies.findLast(r => r.data)?.data;
        const step = plan[replies.length];
        if (!step || (last && !data?.cursor)) return { text: '已完成' };
        if (step === 'pause') return {
          id: 'pause-' + replies.length, name: 'report_partial_result', args: { answer: '当前页面已滚到底部' },
        };
        return {
          id: 'scan-' + replies.length, name: 'dom_scan',
          args: { source, scope: 'list', columns: ['Code'], keyColumn: 1, minOccurrences: 0, filterColumn: 2, operator: 'gt', value: '2',
            cursor: data?.cursor || '', nextRef: data?.nextRef || '', scrollTarget: data?.scrollTarget || '',
            waitForText: [], ...step },
        };
      },
    }, () => {});
    await run.drive();
    return replies;
  }, { binding, source, plan });
}

async function checkPaging({ p, worker, binding, invoke, ok }, custom) {
  await p.evaluate(custom => {
    const root = document.createElement('section');
    root.id = 'scan-fixture';
    root.style.cssText = 'position:fixed;inset:0;z-index:10000;background:white';
    root.innerHTML = `
      <div>
        <table><thead><tr><th>Code</th><th>Quantity</th><th>API Key</th></tr></thead></table>
        <div style="overflow:auto;max-height:120px"><table aria-label="Batches"><tbody></tbody></table></div>
      </div>
      <nav><span aria-current="page"></span><button type="button">Next page</button></nav>
      <form><button>Next page</button></form>
      <ol aria-label="Progress"><li>One</li><li>Two</li></ol>`;
    document.body.prepend(root);
    if (custom) {
      root.querySelector('nav').outerHTML = `
        <div role="group">
          <span title="Previous">‹</span>
          <span>1</span><span>2</span><span>3</span><span title="Next" style="cursor:pointer">›</span>
        </div>`;
    }
    const next = root.querySelector(custom ? '[title=Next]' : 'nav button');
    let page = 1;
    const render = () => {
      root.querySelector('tbody').innerHTML = '<tr><td>Batch-' + page +
        '</td><td>' + (page + 1) + '</td><td>plain-secret-' + page + '</td></tr>';
      if (custom) {
        const numbers = root.querySelectorAll('span:not([title])');
        numbers.forEach((el, i) => el.classList.toggle('is-active', page === i + 1));
        if (page === 3) {
          next.className = 'item-disabled';
          next.style.cssText = 'pointer-events:none';
        }
      } else {
        root.querySelector('[aria-current]').textContent = String(page);
        next.disabled = page === 3;
      }
    };
    render();
    next.onclick = () => {
      root.querySelector('table[aria-label]').setAttribute('aria-busy', 'true');
      setTimeout(() => {
        page++;
        render();
        root.querySelector('table[aria-label]').removeAttribute('aria-busy');
      }, 130);
    };
  }, custom);
  try {
    const initial = await ok(invoke('observe', binding));
    const table = initial.tables.find(t => t.label === 'Batches');
    assert.deepEqual(table.columns, ['Code', 'Quantity', 'API Key']);
    assert.equal(table.coverage.splitHeader, true);
    assert.equal(table.coverage.scope, 'rendered');
    assert.equal(table.rows[0].cells[2], '[已隐藏]');
    assert.doesNotMatch(JSON.stringify(initial), /plain-secret-/);
    const list = initial.tables.find(t => t.label === 'Progress');
    assert.equal(list.kind, 'list');
    assert.deepEqual(list.rows.map(r => r.cells[0]), ['One', 'Two']);
    const pagers = initial.controls.filter(c => c.pager);
    assert.equal(pagers.length, 1);
    assert.equal(pagers[0].pager.page, 1);
    assert.equal(initial.pagination.page, 1);
    assert.equal(pagers[0].role, custom ? 'clickable' : 'button');
    const results = await scanPages(worker, binding, initial.tables.indexOf(table) + 1, [
      { mode: 'page', limit: 1, nextRef: pagers[0].ref },
      { mode: 'page', limit: 1 },
    ]);
    assert.equal(results[0]?.data?.reason, 'batch_limit', JSON.stringify(results));
    assert.equal(results[1]?.data?.reason, 'last_page', JSON.stringify(results));
    assert.deepEqual(results.flatMap(r => r.data.rows.map(row => row.cells[0])), ['Batch-2', 'Batch-3']);
    assert.equal(results[1].data.complete, true);
    assert.equal(results[1].data.coverage.scanned, 3);
    assert.doesNotMatch(JSON.stringify(results), /plain-secret-/);
    const last = await ok(invoke('observe', binding));
    const end = last.controls.find(c => c.pager);
    assert.equal(end.pager.page, 3);
    assert.equal(end.disabled, true);
    assert.equal((await invoke('prepareAction', binding, 'dom_click', { ref: end.ref })).error, 'needs_observation');
    console.log('PASS list scan, split headers, credential columns, ' +
      (custom ? 'custom' : 'native') + ' pagination and checkpoint resume');
  } finally {
    await p.locator('#scan-fixture').evaluate(el => el.remove());
  }
}

async function checkPagerScope({ p, invoke, ok, binding }) {
  const observe = () => ok(invoke('observe', binding));
  const original = p.url();
  await p.evaluate(() => {
    const root = document.createElement('section');
    root.id = 'pager-scope';
    root.style.cssText = 'position:fixed;inset:0;z-index:10000;background:white';
    const range = '<span>Previous</span><span>1</span><span>2</span>';
    root.innerHTML = `
      <nav><button>Previous</button><button>Next</button></nav>
      <nav>${range}<button aria-label="Next">Delete</button></nav>
      <div><b>Previous</b><b aria-current="step">1</b><b>2</b><button>Next</button></div>
      <form>${range}<button>Next</button><button type="button">Next page</button></form>
      <div>${range}<a href="https://example.org/" rel="next">Next</a></div>
      <div>${range}<a href="https://example.org/"><span role="button">Next page</span></a></div>
      <div>${range}<a href="javascript:void(0)">Next</a></div>
      <div>${range}<a href="/export" download>Next</a></div>
      <div>${range}<a href="/open" target="_blank">Next</a></div>
      <section style="height:100px; overflow:auto">
        <input placeholder="Pick one" value="A">
        <div style="height:500px"></div>
        <input placeholder="Pick one" value="B">
        <div>${range}<span>…</span><span>9</span><span tabindex="0">Next</span></div>
      </section>`;
    document.body.prepend(root);
    history.replaceState(null, '', '?current=2&pageSize=25');
  });
  try {
    const atTop = await observe();
    assert.equal(atTop.pagination?.page, 2);
    assert.ok(!atTop.controls.some(c => c.pager));
    const fields = page => page.controls.filter(c => c.label === 'Pick one').map(c => [c.value, c.fieldIndex]);
    assert.deepEqual(fields(atTop), [['A', 1]]);
    await p.locator('#pager-scope section').evaluate(el => { el.scrollTop = el.scrollHeight; });
    const atEnd = await observe();
    assert.deepEqual(fields(atEnd), [['B', 2]]);
    assert.deepEqual(atEnd.controls.filter(c => c.pager).map(c => c.pager.page), [2]);
    const { ref } = atEnd.controls.find(c => c.pager);
    await p.evaluate(() => history.replaceState(null, '', '?current=1&pageSize=25'));
    assert.equal((await invoke('prepareAction', binding, 'dom_click', { ref })).error, 'needs_observation');
    assert.equal((await observe()).pagination?.page, 1);
    await p.locator('#pager-scope').evaluate(el => {
      el.insertAdjacentHTML('afterbegin', '<nav><b aria-current="page">3</b><button>Next page</button></nav>');
    });
    const ambiguous = await observe();
    assert.equal(ambiguous.controls.filter(c => c.pager).length, 2);
    assert.equal(ambiguous.pagination, undefined);
    await p.locator('#pager-scope').evaluate(el => {
      el.innerHTML = `
        <nav>
          <span title="Previous"><button></button></span>
          <ol><li>1</li><li aria-current="page">2</li><li>3</li></ol>
          <span title="Next"><button></button></span>
        </nav>
        <div><span aria-current="page">1</span><a href="?page=2" rel="next">More</a></div>`;
    });
    const wrapped = (await observe()).controls.filter(c => c.pager);
    assert.deepEqual(wrapped.map(c => [c.label, c.pager.page]), [['Next', 2], ['More', 1]]);
    console.log('PASS offscreen page evidence, stable field ordinals, scoped pager recognition and stale ref rejection');
  } finally {
    await p.evaluate(url => {
      document.querySelector('#pager-scope').remove();
      history.replaceState(null, '', url);
    }, original);
  }
}

// A scrolled table can keep its bottom position while changing pages. The
// next batch must read the top of page two before processing its visible tail.
async function checkScrollThenPage({ p, worker, invoke, ok, binding }, projected) {
  const original = p.url();
  await p.evaluate(projected => {
    const root = document.createElement('section');
    root.id = 'long-table';
    root.style.cssText = 'position:fixed;inset:0;z-index:10000;background:white;height:164px;overflow:auto';
    root.innerHTML = `
      <input placeholder="Choose" value="In stock">
      <table aria-label="Inventory" aria-rowcount="9">
        <thead><tr aria-rowindex="1"><th>Code</th><th>Quantity</th></tr></thead>
        <tbody></tbody>
      </table>
      <input placeholder="Choose" value="8 per page">
      <div></div>`;
    document.body.prepend(root);
    const pager = root.lastElementChild;
    function render(page) {
      history.replaceState(null, '', '?page=' + page);
      root.querySelector('tbody').innerHTML = Array.from({ length: 8 }, (_, i) =>
        '<tr style="height:34px" aria-rowindex="' + (i + 2) + '"><td>' + page + '-' + i +
        '</td><td>' + (i % 4) + '</td></tr>').join('');
      // Mixed native and custom controls, interrupted by decorative text.
      // Re-render all the controls so old refs cannot be used on a new page.
      pager.innerHTML = projected
        ? '<span tabindex="0">Previous</span> <button>1</button> <span tabindex="0">2</span> ' +
          '<button>3</button> <span>More pages</span> <span tabindex="0">Next</span>'
        : '<span>Previous</span><span>1</span><span>2</span><span tabindex="0">Next</span>';
      const next = pager.lastElementChild;
      next.setAttribute('aria-disabled', String(page === (projected ? 3 : 2)));
      next.onclick = () => render(page + 1);
    }
    render(1);
  }, projected);
  try {
    const start = await ok(invoke('observe', binding));
    const table = start.tables.find(t => t.label === 'Inventory');
    assert.ok(!start.controls.some(c => c.pager));
    const first = { mode: 'scroll', limit: 12, scrollTarget: table.verticalTarget };
    const finish = { mode: 'both', limit: 12 };
    const plan = projected
      ? [first, { mode: 'both', limit: 1 }, { mode: 'scroll', limit: 12, nextRef: '' }, 'pause', finish]
      : [first, { mode: 'both', limit: 2 }, finish];
    const replies = await scanPages(worker, binding, start.tables.indexOf(table) + 1, plan);
    assert.deepEqual(replies.map(r => r.code || r.data?.reason), projected
      ? ['scroll_end', 'batch_limit', 'scroll_end', 'continuation_available', 'last_page']
      : ['scroll_end', 'batch_limit', 'last_page']);
    assert.equal(replies[0].data.recovery, 'next_page');
    assert.ok(replies[0].data.nextRef);
    if (projected) {
      assert.ok(replies[2].data.nextRef);
      assert.notEqual(replies[0].data.nextRef, replies[2].data.nextRef);
    } else assert.ok(!replies[1].data.nextRef);
    const pages = projected ? 3 : 2;
    const expected = Array.from({ length: pages }, (_, i) => [i + 1 + '-3', i + 1 + '-7']).flat();
    assert.deepEqual(replies.flatMap(r => r.data?.rows.map(row => row.cells[0]) ?? []), expected);
    assert.equal(replies.at(-1).data.coverage.scanned, pages * 8);
    assert.equal(replies.at(-1).data.complete, true);
    console.log(projected
      ? 'PASS projected pagination and a premature Pi pause after page two, resumed through the final page'
      : 'PASS scroll to pager, switch to both, reset page position and resume with offscreen pager');
  } finally {
    await p.evaluate(url => {
      document.querySelector('#long-table').remove();
      history.replaceState(null, '', url);
    }, original);
  }
}

// Start on the wrong slice and let the provider try to answer. Only a
// renewed model turn can choose to return to the beginning of the list.
async function checkGroupedScan({ p, worker, invoke, ok, binding }) {
  const original = p.url();
  await p.evaluate(() => {
    const root = document.createElement('section');
    root.id = 'grouped-scan';
    root.style.cssText = 'position:fixed;inset:0;z-index:10000;background:white';
    document.body.prepend(root);
    function render(n) {
      root.dataset.visits = (root.dataset.visits || '') + n;
      history.replaceState(null, '', '?current=' + n);
      const rows = [['A', 'note'], ['A', 'one'], ['A', 'two'], ['A', 'three']];
      const values = [rows, [['B', 'note'], ['B', 'one'], ['B', 'two'], ['C', 'one']], [['C', 'two'], ['C', 'three']]];
      root.innerHTML = '<table aria-label="Shipments"><thead><tr><th>Batch</th><th>Item</th></tr></thead><tbody>' +
        values[n - 1].map(([id, item]) => '<tr><td>' + id + '</td><td>' + item + '</td></tr>').join('') +
        '</tbody></table><nav><button>Previous</button><button>1</button><button>2</button>' +
        '<button>3</button><button>Next</button></nav>';
      const buttons = root.querySelectorAll('button');
      buttons[n].setAttribute('aria-current', 'page');
      buttons[0].disabled = n === 1;
      buttons[1].onclick = () => render(1);
      buttons[4].disabled = n === 3;
      buttons[4].onclick = () => render(n + 1);
    }
    render(2);
  });
  try {
    const start = await ok(invoke('observe', binding));
    assert.ok(start.pagination.firstRef);
    const outcome = await worker.evaluate(async ({ binding, start }) => {
      const conversation = await historyStore.createConversation('Inventory');
      const task = await historyStore.startRun(conversation.id, '列出本页面超过两条明细的批次');
      await historyStore.updateRun(task.id, { tabId: binding.tabId });
      let round = 0, restart, last;
      const tuples = [];
      const turn = new PiTurn(task, binding, {
        request: async (method, params) => {
          if (method !== 'fixture.sample' || ++round > 6) throw Error('unexpected request');
          const result = params.input.findLast(m => m.role === 'toolResult');
          const reply = result && JSON.parse(result.content);
          if (round === 2) {
            restart = reply.data;
            return { text: 'Only the second page' };
          }
          if (round === 3) return { name: 'dom_click', args: {
            ref: restart.firstRef, externalEffect: false, confirmBeforeAction: false, waitForText: [],
          } };
          if (reply?.data?.coverage) {
            last = reply.data;
            tuples.push(...last.rows.map(r => r.cells[0]));
            if (last.complete) return { text: tuples.join(',') };
          }
          const view = reply?.page ?? start;
          return { name: 'dom_scan', args: {
            source: view.tables.findIndex(t => t.label === 'Shipments') + 1, scope: 'list', mode: 'page',
            columns: ['Batch'], keyColumn: 0, minOccurrences: 3, filterColumn: 2, operator: 'not_equals',
            value: 'note', cursor: last?.cursor || '', nextRef: last?.nextRef || view.controls.find(c => c.pager).ref,
            scrollTarget: '', limit: 1, waitForText: [],
          } };
        },
      }, () => {});
      await turn.drive();
      const replies = (await historyStore.listMessages(conversation.id)).filter(m => m.role === 'assistant');
      const run = await historyStore.getRun(task.id);
      return { reason: restart?.reason, round, replies: replies.map(m => m.text), status: run.status,
        scanned: last?.coverage.scanned, pages: last?.coverage.pages };
    }, { binding, start });
    assert.deepEqual(outcome, {
      reason: 'start_required', round: 6, replies: ['A,C'], status: 'completed', scanned: 10, pages: 3,
    });
    assert.equal(await p.locator('#grouped-scan').getAttribute('data-visits'), '2123');
    console.log('PASS ordinary answer reconsidered, returned to page one, counted groups across three pages');
  } finally {
    await p.evaluate(url => {
      document.querySelector('#grouped-scan').remove();
      history.replaceState(null, '', url);
    }, original);
  }
}
