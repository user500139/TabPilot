import assert from 'node:assert/strict';

// Exercise the isolated kernel with controls whose handles, labels and
// state live on distinct elements. The page itself has no native paginator.
export async function checkPagerControls({ p, binding, invoke, ok }) {
  const original = p.url();
  const observe = () => ok(invoke('observe', binding));
  const pager = async () => {
    const controls = (await observe()).controls.filter(c => c.pager);
    assert.equal(controls.length, 1, JSON.stringify(controls));
    return controls[0];
  };
  const root = p.locator('#pager-fixture');
  await p.evaluate(() => {
    const pane = document.createElement('section');
    pane.id = 'pager-fixture';
    pane.style.cssText = 'position:fixed;inset:0;z-index:20000;background:white';
    document.body.prepend(pane);
    pane.innerHTML = `
      <div style="display:flex;gap:12px">
        <span class="is-disabled"><span tabindex="0" title="Previous">‹</span></span>
        <div style="display:contents">
          <div aria-label="Page numbers" style="display:flex;gap:8px">
            <div><b tabindex="0">1</b></div>
            <span id="middle"><b tabindex="0">2</b></span>
            <span hidden aria-current="page">2</span>
            <span><b tabindex="0">3</b></span>
            <span title="Jump forward 5 pages"><svg width="16" height="10"></svg></span>
            <span><b tabindex="0">12</b></span>
          </div>
          <span><span hidden>unused</span><span tabindex="0" title="Next"><i>chevron_right</i></span></span>
        </div>
      </div>`;
    pane.querySelector('[title=Next]').onclick = () => {
      pane.querySelector('.is-disabled').className = '';
      pane.querySelector('#middle').setAttribute('data-state', 'active');
    };
  });
  try {
    const start = await pager();
    assert.equal(start.role, 'clickable');
    assert.equal(start.pager.page, 1);
    await ok(invoke('execute', binding, 'dom_click', { ref: start.ref }));
    const moved = await pager();
    assert.equal(moved.pager.page, 2);
    assert.notEqual(moved.ref, start.ref);
    await root.locator('#middle').evaluate(el => el.setAttribute('aria-current', 'step'));
    assert.equal((await invoke('prepareAction', binding, 'dom_click', { ref: moved.ref })).error, 'needs_observation');

    // The same projected number sequence can be a real pager, a wizard,
    // or an unsafe command. Each case is deliberately the only sequence.
    const strip = '<span tabindex="0">Previous</span><b tabindex="0">1</b><b tabindex="0">2</b>';
    const forward = '<span tabindex="0">Next</span>';
    const show = async (markup, page = 1) => root.evaluate((pane, { html, page }) => {
      pane.innerHTML = html;
      history.replaceState(null, '', '?current=' + page);
    }, { html: markup, page });
    for (const markup of [
      '<form>' + strip + forward + '</form>',
      '<div>' + strip + '<button type="submit">Next</button></div>',
      '<div>' + strip + '<span tabindex="0" data-action="submit">Next</span></div>',
      '<div>' + strip + '<span tabindex="0" aria-label="Next">Pay</span></div>',
      '<div>' + strip + '<a href="/checkout">Next</a></div>',
      '<div>' + strip + '<a href="//example.org/?page=2">Next</a></div>',
      '<div>' + strip + '<b aria-current="step">3</b>' + forward + '</div>',
      '<div>' + strip + '<b aria-current="page">3</b><b aria-current="page">4</b>' + forward + '</div>',
      '<div>' + strip + '<b style="display:none">3</b><button>Remove</button>' + forward + '</div>',
    ]) {
      await show(markup);
      assert.ok(!(await observe()).controls.some(c => c.pager), markup);
    }

    await show('<div>' + strip + '<span>More pages</span>' + forward + '</div>');
    const projected = await pager();
    assert.equal(projected.pager.page, 1);
    await p.evaluate(() => history.replaceState(null, '', '?current=2'));
    assert.equal((await invoke('prepareAction', binding, 'dom_click', { ref: projected.ref })).error, 'needs_observation');
    assert.equal((await pager()).pager.page, 2);
    assert.ok((await observe()).pagination.firstRef);
    await root.locator('div > span:last-child').evaluate(el => el.classList.add('item-disabled'));
    const last = await pager();
    assert.ok(last.disabled);
    assert.equal((await invoke('prepareAction', binding, 'dom_click', { ref: last.ref })).error, 'needs_observation');
    await root.locator('div > span:last-child').evaluate(el => {
      el.removeAttribute('tabindex');
      el.style.pointerEvents = 'none';
    });
    assert.ok((await pager()).disabled);
    await show('<div>' + strip + forward + '</div>');
    await p.evaluate(() => history.replaceState(null, '', '?page=9'));
    assert.ok(!(await observe()).controls.some(c => c.pager));

    // Next is prioritized in the observation. Only the 1 in its DOM strip
    // should be offered, even if another visible button has the same name.
    const numbered = first => '<div><span tabindex="0">Previous</span>' + first +
      [2, 3, 4, 5, 27].map(n => '<span tabindex="0">' + n + '</span>').join('') + forward + '</div>';
    const secondPage = numbered('<span tabindex="0">1</span>');
    await show('<button>1</button><p>Second batch</p>' + secondPage, 2);
    await root.evaluate(pane => {
      pane.querySelector('div > span:nth-child(2)').onclick = () => {
        history.replaceState(null, '', '?current=1');
        pane.querySelector('p').textContent = 'First batch';
      };
    });
    const second = await observe();
    assert.equal(second.pagination.page, 2);
    const ref = second.pagination.firstRef;
    assert.equal(second.controls.find(c => c.ref === ref)?.role, 'clickable');
    const prepared = await ok(invoke('prepareAction', binding, 'dom_click', { ref }));
    assert.equal(prepared.confirmation, null);
    assert.equal(await root.locator('p').textContent(), 'Second batch');
    await ok(invoke('execute', binding, 'dom_click', { ref }));
    const first = await observe();
    assert.deepEqual(first.pagination, { page: 1 });
    assert.match(first.text, /First batch/);

    await show(numbered('<a href="?current=1">1</a>'), 4);
    const fourth = await observe();
    assert.equal(fourth.pagination.page, 4);
    assert.ok(fourth.pagination.firstRef);
    await root.locator('a').evaluate(el => el.href = '?current=3');
    assert.equal((await invoke('prepareAction', binding, 'dom_click',
      { ref: fourth.pagination.firstRef })).error, 'needs_observation');
    await show('<section style="height:40px;overflow:auto"><div style="height:200px"></div>' +
      secondPage + '</section>', 2);
    assert.deepEqual((await observe()).pagination, { page: 2 });
    await root.locator('section').evaluate(el => el.scrollTop = el.scrollHeight);
    assert.ok((await observe()).pagination.firstRef);
    for (const markup of [
      secondPage + secondPage,
      numbered(''),
      numbered('<button>1</button><button>1</button>'),
      numbered('<button disabled>1</button>'),
      numbered('<span class="is-disabled"><span tabindex="0">1</span></span>'),
      numbered('<button style="pointer-events:none">1</button>'),
      numbered('<button aria-label="1">Delete</button>'),
      numbered('<button data-action="submit">1</button>'),
      numbered('<button type="submit">1</button>'),
      numbered('<a href="//example.org/?current=1">1</a>'),
      numbered('<a href="?current=1&filter=other">1</a>'),
      numbered('<a href="?current=3">1</a>'),
    ]) {
      await show(markup, 2);
      assert.equal((await observe()).pagination?.firstRef, undefined, markup);
    }
    console.log('PASS explicit first-page return from a numbered strip and ambiguous or unsafe first targets');
    console.log('PASS nested custom paging, hidden labels, icon gaps, projected controls and invalidation');
  } finally {
    await root.evaluate((pane, url) => {
      pane.remove();
      history.replaceState(null, '', url);
    }, original);
  }
}
