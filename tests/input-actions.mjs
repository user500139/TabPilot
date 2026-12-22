import assert from 'node:assert/strict';

export async function checkInputActions({ p, binding, invoke, ok, rejected }) {
  const observe = () => ok(invoke('observe', binding));
  const control = async label => (await observe()).controls.find(c => c.label === label);
  const execute = (name, args) => ok(invoke('execute', binding, name, args, null));
  const select = async (label, start, end = start) => {
    const ref = (await control(label)).ref;
    await execute('dom_selection', { ref, start, end });
    const result = await control(label);
    assert.equal(result.focused, true);
    assert.deepEqual(result.selection, { start, end });
    return ref;
  };
  await p.evaluate(() => {
    const test = document.createElement('section');
    test.id = 'input-fixture';
    test.style.cssText = 'position:fixed;inset:0;padding:12px;background:white;z-index:9999';
    test.innerHTML = `
      <input aria-label="Phrase" value="abcde"><textarea aria-label="Next"></textarea>
      <input aria-label="Hidden" type="password" value="example">
      <div contenteditable="true" aria-label="Editor"><div>Red</div><p>Sea</p><blockquote>Original</blockquote></div>
      <button class="pointer">View</button><button class="commit">Submit</button>
      <div id="test-shadow"></div><iframe></iframe>`;
    document.body.prepend(test);
    const events = [];
    test.events = events;
    const target = test.querySelector('.pointer');
    for (const name of ['pointerover','contextmenu','dblclick','wheel']) {
      target.addEventListener(name, event => {
        event.preventDefault();
        if (event.isTrusted) events.push([name, event.deltaX || 0, event.deltaY || 0]);
      }, { passive: false });
    }
    const phrase = test.querySelector('input');
    phrase.onkeydown = event => { if (event.isTrusted) events.push([event.key, event.ctrlKey]); };
    test.querySelector('#test-shadow').attachShadow({ mode: 'open' }).innerHTML =
      '<input aria-label="Widget" value="light">';
    test.querySelector('iframe').contentDocument.body.innerHTML =
      '<input aria-label="Frame" value="hello">';
  });
  const root = p.locator('#input-fixture');
  const point = async (selector = '.pointer') => {
    const { data: shot, summary } = await execute('cdp_screenshot', {});
    assert.ok(shot.snapshot, summary);
    const rect = await root.locator(selector).boundingBox();
    return {
      snapshot: shot.snapshot,
      x: Math.round((rect.x + rect.width / 2) * shot.imageWidth / shot.viewport.width),
      y: Math.round((rect.y + rect.height / 2) * shot.imageHeight / shot.viewport.height),
    };
  };
  try {
    let ref = await select('Phrase', 1, 4);
    await execute('cdp_type', { ref, value: 'A2中' });
    assert.equal((await control('Phrase')).value, 'aA2中e');
    assert.equal((await control('Phrase')).ref, ref);
    assert.deepEqual(await root.evaluate(r => r.events.slice(-3).map(e => e[0])), ['A','2','中']);
    await execute('cdp_shortcut', { ref, key: 'A', modifiers: ['Control'] });
    assert.deepEqual((await control('Phrase')).selection, { start: 0, end: 5 });
    await execute('cdp_key', { ref, key: 'Tab' });
    assert.equal((await control('Next')).focused, true);
    const next = (await control('Next')).ref;
    await execute('cdp_shortcut', { ref: next, key: 'Tab', modifiers: ['Shift'] });
    assert.equal((await control('Phrase')).focused, true);
    await select('Phrase', 1);
    await execute('cdp_key', { ref, key: 'Delete' });
    const edited = await control('Phrase');
    assert.equal(edited.value, 'a2中e');
    ref = edited.ref;
    const approval = await ok(invoke('prepareAction', binding, 'cdp_shortcut',
      { ref, key: 'Enter', modifiers: ['Meta'] }));
    assert.match(approval.confirmation, /Meta\+Enter/);
    const pw = (await control('Hidden')).ref;
    await execute('dom_selection', { ref: pw, start: 0, end: 2 });
    assert.equal((await control('Hidden')).selection, undefined);

    const editor = await select('Editor', 4, 7);
    await execute('cdp_type', { ref: editor, value: 'Blue' });
    const content = (await control('Editor')).value;
    assert.match(content, /^Red\nBlue/);
    assert.equal(await root.locator('blockquote').textContent(), 'Original');
    await rejected(invoke('execute', binding, 'dom_selection', {
      ref: (await control('Editor')).ref, start: 0, end: content.length,
    }, null), 'edit_blocked');
    const richRef = (await control('Editor')).ref;
    await execute('cdp_shortcut', { ref: richRef, key: 'A', modifiers: ['Meta'] });
    await rejected(invoke('execute', binding, 'cdp_key', { ref: richRef, key: 'Delete' }, null), 'confirmation');
    assert.equal((await control('Editor')).value, content);
    for (const [label, expected] of [['Widget','l!ight'], ['Frame','h!ello']]) {
      const nested = await select(label, 1);
      await execute('cdp_type', { ref: nested, value: '!' });
      assert.equal((await control(label)).value, expected);
    }

    await execute('cdp_hover', await point());
    await execute('cdp_wheel', { ...await point(), deltaX: 24, deltaY: -130 });
    for (const name of ['cdp_right_click', 'cdp_double_click']) {
      const result = await execute(name, await point());
      assert.equal(result.receipt.delivery, 'matched');
    }
    const events = await root.evaluate(r => r.events);
    assert.ok(events.some(([name]) => name === 'pointerover'));
    assert.ok(events.some(([name]) => name === 'contextmenu'));
    assert.ok(events.some(([name]) => name === 'dblclick'));
    assert.ok(events.some(([name, x, y]) => name === 'wheel' && x === 24 && y === -130));
    await rejected(invoke('prepareAction', binding, 'cdp_double_click', await point('.commit')), 'confirmation');
    await select('Phrase', 0);
    await root.evaluate(r => {
      r.querySelector('input').oninput = () => r.querySelector('textarea').focus();
    });
    await rejected(invoke('execute', binding, 'cdp_type', { ref, value: '123' }, null), 'edit_unverified');
    assert.equal((await control('Next')).value, '');
    assert.equal((await control('Phrase')).value, '1a2中e');
    console.log('PASS pointer gestures, shortcuts, typing, selection, focus changes and protected text');
  } finally {
    await root.evaluate(r => r.remove());
  }
}
