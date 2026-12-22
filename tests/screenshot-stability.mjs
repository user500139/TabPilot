import assert from 'node:assert/strict';

// Run from the disposable Chrome adapter fixture. Inject changes exactly between
// capture and verification, avoiding timing dependencies on setInterval or the GPU.
export async function checkScreenshotStability({ worker, page }) {
  const test = await page.context().newPage();
  try {
    const url = new URL('/screenshot-stability', page.url()).href;
    await test.goto(url);
    await test.setContent(`<!doctype html>
      <style>
        button { position: absolute; top: 20px; left: 20px }
        #private { position: absolute; top: 110px; left: 20px }
      </style>
      <button>Inspect</button>
      <div data-private id="private">private fixture</div>
      <output data-mode="ready">Ready</output>`);
    const results = await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url });
      const binding = await api.bindTab(tab.id);
      const observation = await api.observe(binding);
      const ref = observation.controls.find(c => c.label === 'Inspect').ref;
      const rpc = async () => { throw new Error('Unexpected bridge call'); };
      const mutate = kind => chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [kind],
        func: kind => {
          const status = document.querySelector('output');
          if (kind === 'noise') {
            status.setAttribute('data-mode', 'ready');
            const marker = document.createComment('tick');
            status.append(marker);
            marker.data = 'tock';
            marker.remove();
          } else if (kind === 'text') {
            status.firstChild.data += '.';
          } else if (kind === 'hidden') {
            document.head.dataset.tick = String(Number(document.head.dataset.tick || 0) + 1);
          } else if (kind === 'embed') {
            document.body.append(document.createElement('iframe'));
          } else if (kind === 'transient') {
            status.setAttribute('data-private', '');
            status.removeAttribute('data-private');
          } else if (kind === 'mask' || kind === 'layout') {
            // CSSOM changes are invisible to MutationObserver.
            const rule = document.styleSheets[0].cssRules[kind === 'mask' ? 1 : 0];
            rule.style.left = (parseInt(rule.style.left, 10) + 5) + 'px';
          }
        },
      });
      const original = chrome.debugger.sendCommand;
      let captures, mode;
      chrome.debugger.sendCommand = async (target, method, params) => {
        const raw = await original.call(chrome.debugger, target, method, params);
        if (target.tabId === tab.id && method === 'Page.captureScreenshot') {
          captures++;
          if (mode === 'resize' && captures <= 2) {
            await original.call(chrome.debugger, target, 'Emulation.setDeviceMetricsOverride', {
              width: 800 + captures, height: 600, deviceScaleFactor: 1, mobile: false,
            });
          } else await mutate(mode);
        }
        return raw;
      };
      async function capture(kind, original = true, crop = false) {
        captures = 0;
        mode = kind;
        try {
          const { data, image } = await api.executeAction(binding,
            crop ? 'cdp_inspect_control' : 'cdp_screenshot', crop ? { ref } : {},
            rpc, null, undefined, undefined, original);
          return { captures, snapshot: data.snapshot, width: data.viewport.width,
            readOnly: data.readOnly, hasImage: image?.startsWith('data:image/jpeg;base64,'),
            mode: data.screenshotMode, cropped: data.cropCss.w < data.viewport.width };
        } catch (e) {
          return { captures, code: e.code, message: e.message };
        }
      }
      async function validate(snapshot) {
        try {
          await api.prepareAction(binding, 'cdp_click', { snapshot, x: 30, y: 30, externalEffect: false, confirmBeforeAction: false, waitForText: [] });
          return 'valid';
        } catch (e) {
          return e.code;
        }
      }
      try {
        const revision = await api.pageRevision(binding);
        const noise = await capture('noise');
        const woke = revision !== await api.pageRevision(binding);
        await mutate('noise');
        const valid = await validate(noise.snapshot);
        await mutate('layout');
        const stale = await validate(noise.snapshot);
        const resize = await capture('resize');
        // Moving a control with CSSOM, and then undoing that move, restores
        // its old stamp. A read-only result must still revoke the old ID.
        const changed = await capture('layout');
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => { document.styleSheets[0].cssRules[0].style.left = '25px'; },
        });
        const revoked = await validate(resize.snapshot);
        const dynamic = [changed, await capture('hidden'), await capture('text'),
          await capture('hidden', true, true), await capture('mask'), await capture('transient')];
        const failures = {};
        for (const kind of ['text', 'transient', 'layout', 'mask']) failures[kind] = await capture(kind, false);
        await mutate('embed');
        const embedded = await capture('noise');
        const embeddedMasked = await capture('noise', false);
        return { noise, woke, valid, stale, resize, revoked, dynamic, failures, embedded, embeddedMasked };
      } finally {
        chrome.debugger.sendCommand = original;
        await api.releaseBrowser(binding, rpc);
      }
    }, url);
    // The first debugger attachment can itself change the viewport.
    assert.ok(results.noise.snapshot && results.noise.captures <= 4, JSON.stringify(results.noise));
    assert.ok(results.woke, 'Noise must still wake page revision polling');
    assert.equal(results.valid, 'valid');
    assert.equal(results.stale, 'needs_observation', 'Moved target must invalidate a saved snapshot');
    assert.equal(results.resize.captures, 3, JSON.stringify(results.resize));
    assert.equal(results.resize.width, 802);
    assert.ok(results.resize.snapshot);
    assert.equal(results.revoked, 'needs_observation');
    for (const frame of results.dynamic) {
      assert.equal(frame.hasImage, true, JSON.stringify(frame));
      assert.equal(frame.mode, 'original');
      assert.equal(frame.readOnly, true);
      assert.equal(frame.snapshot, undefined);
    }
    assert.equal(results.dynamic[3].cropped, true);
    assert.ok(results.embedded.snapshot);
    assert.ok(results.embeddedMasked.snapshot);
    assert.equal(results.embeddedMasked.mode, 'masked');
    for (const failure of Object.values(results.failures)) {
      assert.equal(failure.code, 'needs_observation', JSON.stringify(failure));
      assert.ok(failure.captures > 0 && failure.captures <= 4);
      assert.equal(failure.snapshot, undefined);
    }
    assert.match(results.failures.text.message, /内容/);
    assert.match(results.failures.transient.message, /属性/);
    assert.match(results.failures.layout.message, /布局/);
    assert.match(results.failures.mask.message, /遮罩/);
    console.log('Screenshots passed: read-only dynamic frames, crops, embeds, expired clicks, resize and strict masking.');
  } finally {
    await test.close();
    await page.bringToFront();
  }
}
