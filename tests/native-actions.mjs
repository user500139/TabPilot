import assert from 'node:assert/strict';

export async function checkNativeActions({ p, binding, invoke, ok, rejected }) {
  // Playwright otherwise auto-dismisses native dialogs before the extension
  // can check their type and exact message. Only the extension responds here.
  const keepOpen = () => {};
  p.on('dialog', keepOpen);
  await p.evaluate(() => {
    const root = document.createElement('section');
    root.id = 'native-actions';
    root.style.cssText = 'position:fixed;inset:0;z-index:9999;background:white';
    root.innerHTML = '<button>Open Alert</button><button>Question</button><button>Choose label</button>' +
      '<a href="/sample" download="sample.html">Download sample</a>';
    document.body.prepend(root);
    const buttons = root.querySelectorAll('button');
    buttons[0].onclick = () => { alert('Ready'); root.dataset.output = 'done'; };
    buttons[1].onclick = () => { root.dataset.output = String(confirm('Continue?')); };
    buttons[2].onclick = () => { root.dataset.output = String(prompt('Label?', 'default-value')); };
  });
  const root = p.locator('#native-actions');
  const ref = async label => (await ok(invoke('observe', binding))).controls.find(c => c.label === label).ref;
  const dialog = async (name, kind, expected, accept, response = '') => {
    const args = { ref: await ref(name), kind, expected, accept, response };
    const { confirmation } = await ok(invoke('prepareAction', binding, 'cdp_dialog', args));
    assert.ok(confirmation.includes(expected));
    assert.ok(confirmation.includes(response));
    await rejected(invoke('execute', binding, 'cdp_dialog', args, null), 'confirmation');
    if (response) await rejected(invoke('execute', binding, 'cdp_dialog',
      { ...args, response: 'altered' }, confirmation), 'confirmation');
    const { data } = await ok(invoke('execute', binding, 'cdp_dialog', args, confirmation));
    assert.ok(!JSON.stringify(data).includes('default-value'));
    return data;
  };
  try {
    assert.equal((await dialog('Open Alert', 'alert', 'Ready', true)).status, 'accepted');
    assert.equal(await root.getAttribute('data-output'), 'done');
    assert.equal((await dialog('Question', 'confirm', 'Continue?', false)).status, 'dismissed');
    assert.equal(await root.getAttribute('data-output'), 'false');
    assert.equal((await dialog('Question', 'confirm', 'Continue?', true)).status, 'accepted');
    assert.equal(await root.getAttribute('data-output'), 'true');
    assert.equal((await dialog('Question', 'confirm', 'Something else', true)).status, 'mismatch');
    assert.equal(await root.getAttribute('data-output'), 'false');
    assert.equal((await dialog('Choose label', 'prompt', 'Label?', true, 'red')).status, 'accepted');
    assert.equal(await root.getAttribute('data-output'), 'red');

    const args = { ref: await ref('Download sample') };
    await rejected(invoke('prepareAction', binding, 'dom_click', args), 'unsupported_link');
    const { confirmation } = await ok(invoke('prepareAction', binding, 'cdp_download', args));
    assert.ok(confirmation.includes('下载文件'));
    await rejected(invoke('execute', binding, 'cdp_download', args, null), 'confirmation');
    const [download, { data }] = await Promise.all([
      p.waitForEvent('download', { timeout: 7000 }),
      ok(invoke('execute', binding, 'cdp_download', args, confirmation)),
    ]);
    assert.equal(await download.failure(), null);
    assert.equal(download.suggestedFilename(), 'sample.html');
    assert.deepEqual(data, { dispatched: true, status: 'completed', verified: true });
    console.log('PASS native dialog checks, exact match and rejection, download verification');
  } finally {
    p.off('dialog', keepOpen);
    await root.evaluate(el => el.remove());
  }
}
