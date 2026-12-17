import assert from 'node:assert/strict';

// Run in the fixture extension against a loopback page, with no real mail or model calls.
export async function checkRichText({ p, worker, binding, invoke, ok }) {
  const editor = p.locator('#editor');
  const observe = async () => (await ok(invoke('observe', binding))).controls.find(c => c.label === '邮件正文');
  const setup = async (html = '', behavior = '') => {
    await p.evaluate(({ html, behavior }) => {
      document.querySelector('#editor')?.remove();
      const el = document.createElement('div');
      el.id = 'editor';
      el.contentEditable = 'true';
      el.setAttribute('aria-label', '邮件正文');
      el.style.cssText = 'min-height:20px;white-space:normal;line-height:20px';
      el.innerHTML = html;
      document.body.prepend(el);
      window.edits = [];
      if (behavior === 'focus') el.onfocus = () => {
        const sel = getSelection();
        if (sel.rangeCount) sel.collapseToEnd();
      };
      const redirect = () => document.querySelector('[name="draft"]').focus();
      if (behavior === 'redirect') el.onfocus = redirect;
      if (behavior === 'redirect-later') el.onfocus = () => queueMicrotask(redirect);
      const reset = () => {
        const start = el.firstChild.nodeName === 'BR' ? el : el.firstChild;
        getSelection().collapse(start, 0);
        window.edits.push('reset');
      };
      if (behavior === 'microtask') el.onfocus = () => queueMicrotask(reset);
      if (behavior === 'host-start') el.onfocus = () => queueMicrotask(() => getSelection().collapse(el, 0));
      if (behavior === 'after-br') el.onfocus = () => queueMicrotask(() => getSelection().collapse(el.firstChild, 1));
      if (behavior === 'on-br') el.onfocus = () => queueMicrotask(() => getSelection().collapse(el.firstChild.firstChild, 0));
      if (behavior === 'select-br') el.onfocus = () => queueMicrotask(() => getSelection().selectAllChildren(el.firstChild));
      if (behavior === 'empty-text') el.onfocus = () => queueMicrotask(() => {
        const node = document.createTextNode('');
        el.firstChild.prepend(node);
        getSelection().collapse(node, 0);
      });
      if (behavior === 'whole-editor') el.onfocus = () => queueMicrotask(() => getSelection().selectAllChildren(el));
      if (behavior === 'boundary') el.onfocus = () => queueMicrotask(() => getSelection().collapse(el, 1));
      if (behavior === 'resign') el.onfocus = () => queueMicrotask(() => {
        const signature = el.querySelector('xm-signature');
        signature.replaceWith(signature.cloneNode(true));
      });
      if (behavior === 'selection') el.onfocus = () => {
        document.addEventListener('selectionchange', reset, { once: true });
        // Deliver the editor callback before dispatch even on fast machines.
        queueMicrotask(() => document.dispatchEvent(new Event('selectionchange')));
      };
      if (behavior === 'quote') el.onfocus = () => queueMicrotask(() => {
        // A synthetic event must not consume the guard for the actual insertion.
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true }));
        getSelection().collapse(el.querySelector('blockquote'), 0);
      });
      el.addEventListener('beforeinput', e => {
        if (!e.isTrusted) return window.edits.push('synthetic');
        window.edits.push(e.type);
        if (behavior === 'cancel' || behavior === 'custom') e.preventDefault();
        if (behavior === 'custom') setTimeout(() => { el.textContent = '延迟生效'; }, 120);
      });
      el.addEventListener('input', e => {
        window.edits.push(e.type);
        if (behavior === 'revert') requestAnimationFrame(() => { el.innerHTML = html; });
        if (behavior === 'delay') {
          const next = el.innerHTML;
          el.innerHTML = html;
          setTimeout(() => { el.innerHTML = next; }, 120);
        }
        if (behavior === 'format') el.textContent = el.innerText.replace(/\s/g, '');
      });
      el.addEventListener('keydown', e => window.edits.push(e.key));
    }, { html, behavior });
    const field = await observe();
    assert.equal(field?.richText, true);
    return field;
  };
  const events = () => p.evaluate(() => window.edits);
  const dispatchedOnce = async () => assert.equal((await events()).filter(s => s === 'beforeinput').length, 1);
  const edit = (field, value, mode = 'replace') =>
    invoke('execute', binding, 'dom_fill', { ref: field.ref, value, mode }, null);
  const fill = async (field, value, mode) => {
    const output = await edit(field, value, mode);
    if (output.error) assert.fail(JSON.stringify({ mode, output, html: await editor.innerHTML(), current: await observe() }));
    const result = output.data;
    assert.equal(result.data.verified, true);
    return result.data;
  };
  try {
    let field = await setup('旧内容', 'focus');
    const body = '您好：\n\n请停止  推送。\n谢谢。';
    await fill(field, body);
    assert.equal((await observe()).value, body);
    assert.equal(await editor.evaluate(el => el.clientHeight), 80);
    assert.ok((await events()).includes('beforeinput'));
    assert.ok((await events()).includes('input'));
    assert.ok(!(await events()).includes('Enter'));
    const count = (await events()).length;
    assert.equal((await fill(await observe(), body)).dispatched, false);
    assert.equal((await events()).length, count);
    field = await setup('<br>');
    await editor.evaluate(el => { el.style.whiteSpace = 'pre-wrap'; });
    await fill(field, '甲\r\n\r\n乙  丙\n');
    assert.equal((await observe()).value, '甲\n\n乙  丙\n');
    await fill(await observe(), '');
    assert.equal((await observe()).value, '');

    const tail = '<div class="gmail_signature">签名</div><blockquote>引用原文</blockquote>';
    // Mirror QQ Mail's reply structure using only synthetic data.
    const originalMail = '<article data-mail-origin="true">模拟原件</article><div><br></div>';
    const qqTail = '<xm-signature contenteditable="false">测试签名</xm-signature>' +
      '<div><br></div><div><br></div>' + originalMail;
    for (const [behavior, suffix] of [
      ['microtask', qqTail], ['host-start', qqTail], ['after-br', qqTail], ['microtask', originalMail],
      ['on-br', qqTail], ['select-br', qqTail], ['empty-text', qqTail],
    ]) {
      field = await setup('<div><br></div>' + suffix, behavior);
      assert.equal(field.protectedTail, true);
      await fill(field, body);
      assert.ok((await editor.innerHTML()).endsWith(suffix));
      assert.ok((await observe()).value.startsWith(body));
      await dispatchedOnce();
    }
    for (const [behavior, reason] of [
      ['boundary', /离开空白正文/], ['whole-editor', /离开空白正文/], ['resign', /保护区域/],
    ]) {
      const html = '<div><br></div>' + qqTail;
      field = await setup(html, behavior);
      const result = await edit(field, body);
      assert.equal(result.error, 'edit_unverified');
      assert.match(result.message, reason);
      assert.equal(await editor.innerHTML(), html);
      assert.ok(!(await events()).includes('input'));
    }
    for (const [html, behavior, suffix] of [
      ['<div><br class="placeholder"></div>', 'microtask', tail],
      ['<p><br></p>', 'microtask', ''],
      ['<div><br></div>', 'selection', ''],
      ['<p><br class="placeholder"></p>', 'selection', tail],
      ['<br>', 'microtask', ''],
    ]) {
      field = await setup(html + suffix, behavior);
      await fill(field, body);
      assert.equal((await observe()).value, body + (suffix ? '\n签名\n引用原文' : ''));
      if (suffix) assert.ok((await editor.innerHTML()).endsWith(suffix));
      assert.equal((await events())[0], 'reset');
      await dispatchedOnce();
    }
    field = await setup('<div><br></div>' + tail);
    assert.equal(field.protectedTail, true);
    await fill(field, body);
    assert.ok((await editor.innerHTML()).endsWith(tail));
    assert.equal((await observe()).value, body + '\n签名\n引用原文');
    await fill(await observe(), '补充', 'append');
    assert.equal((await observe()).value, body + '补充\n签名\n引用原文');
    assert.ok((await editor.innerHTML()).endsWith(tail));
    field = await setup(tail);
    assert.equal((await edit(field, body)).error, 'edit_blocked');
    assert.equal(await editor.innerHTML(), tail);
    field = await setup('甲乙');
    await editor.evaluate(el => { el.focus(); getSelection().collapse(el.firstChild, 1); });
    await fill(field, '丙', 'insert');
    assert.equal((await observe()).value, '甲丙乙');
    field = await setup('旧内容');
    await editor.evaluate(el => { el.textContent = '用户修改'; });
    assert.equal((await edit(field, '不该写入')).error, 'edit_blocked');
    assert.equal(await editor.innerText(), '用户修改');
    field = await setup('旧内容', 'redirect');
    assert.equal((await edit(field, '不该写入')).error, 'edit_blocked');
    assert.equal(await p.locator('[name="draft"]').inputValue(), '');
    for (const [behavior, reason] of [
      ['microtask', /选区/], ['quote', /选区/], ['redirect-later', /焦点/],
      ['cancel', /网页取消/], ['revert', /恢复/], ['format', /换行或空格/],
    ]) {
      const original = behavior === 'quote' ? '<div><br></div>' + tail : '原文保密样本';
      field = await setup(original, behavior);
      const result = await edit(field, '私密草稿 多个 空格');
      assert.equal(result.error, 'edit_unverified', JSON.stringify(result));
      assert.match(result.message, reason, behavior);
      assert.doesNotMatch(JSON.stringify(result), /私密草稿|原文保密样本|引用原文/);
      if (behavior !== 'format') assert.equal(await editor.innerHTML(), original);
      if (behavior === 'quote') assert.ok((await events()).includes('synthetic'));
      if (behavior === 'redirect-later') assert.equal(await p.locator('[name="draft"]').inputValue(), '');
      else await dispatchedOnce();
    }
    for (const behavior of ['delay', 'custom']) {
      field = await setup('旧内容', behavior);
      await fill(field, '延迟生效');
      assert.equal((await observe()).value, '延迟生效');
      await dispatchedOnce();
    }

    // A connected Playwright bridge owns the debugger. A local editor command
    // must use the same range and verification without requesting pw.release.
    field = await setup('<p><br></p>' + tail);
    const bridge = await worker.evaluate(async ({ binding, ref, body }) => {
      const calls = [];
      const rpc = async method => { calls.push(method); return { ready: true }; };
      await api.connectPlaywright(binding, rpc);
      try {
        const result = await api.executeAction(binding, 'dom_fill', { ref, value: body, mode: 'replace', waitForText: [] }, rpc);
        const ready = await api.playwrightReady(binding, rpc);
        return { ready, calls: [...calls], data: result.data };
      } finally {
        await api.releasePlaywright(binding, rpc);
      }
    }, { binding, ref: field.ref, body });
    assert.deepEqual(bridge.calls, ['pw.connect', 'pw.status']);
    assert.ok(bridge.ready && bridge.data.verified);
    assert.equal((await observe()).value, body + '\n签名\n引用原文');
    assert.ok((await editor.innerHTML()).endsWith(tail));
    console.log('Rich text passed: CDP, caret resets, focus, paragraphs, spaces, modes, quotes, cancellation, reconciliation, diagnostics and bridge preservation.');
  } finally {
    await editor.evaluate(el => el.remove());
  }
}
