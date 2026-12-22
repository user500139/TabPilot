import assert from 'node:assert/strict';

export async function checkNestedCapture({ worker, page }) {
  const p = await page.context().newPage();
  const url = new URL('/nested-capture', page.url()).href;
  let binding;
  try {
    await p.goto(url);
    await p.setContent(`<!doctype html>
      <style>
        body{margin:0;min-height:2100px}
        #host{display:block;height:50px}
        iframe,video,#panel,#cover{position:absolute;left:10px;width:260px;height:120px}
        #frame{top:60px;border:3px solid}
        #opaque{top:205px;background:magenta}
        video{left:315px;top:70px;background:cyan}
        #panel{top:225px;left:315px;overflow:auto}
        #panel div{height:900px;background:linear-gradient(red,blue)}
        #cover{top:60px;background:white;z-index:2}
      </style>
      <div id="host"></div>
      <iframe id="frame"></iframe>
      <iframe id="opaque" sandbox srcdoc="<button>Opaque control</button>"></iframe>
      <video></video>
      <div aria-label="Scrollable" id="panel"><div>long panel</div></div>
      <div hidden id="cover"></div>
      <button style="position:absolute;top:calc(100vh + 40px);left:40px">New page control</button>
      <div style="margin-top:340px">fixture-password fixture-shadow-secret</div>
      <button style="position:absolute;top:12px;left:345px;background:lime;width:90px;height:32px"><img alt="Print"></button>`);
    await p.evaluate(() => {
      const shadow = document.querySelector('#host').attachShadow({ mode: 'open' });
      shadow.innerHTML = 'Shadow text<button>One</button><input type="password" value="fixture-shadow-secret">';
      const child = document.querySelector('#frame').contentDocument;
      child.body.innerHTML = '<button>Two</button><span>Frame text</span><input aria-label="Inner field"><input type="password" value="fixture-password"><div id="inner"></div>';
      child.getElementById('inner').attachShadow({ mode: 'open' }).innerHTML = '<button>Three</button>';
      for (const root of [shadow, child, child.getElementById('inner').shadowRoot])
        root.querySelector('button').onclick = e => { e.target.dataset.clicked = 'yes'; };
    });
    binding = await worker.evaluate(async target => {
      const [tab] = await chrome.tabs.query({ url: target });
      return api.bindTab(tab.id);
    }, url);
    const invoke = (name, args = {}, masked = false) => worker.evaluate(async ([binding, name, args, masked]) => {
      try {
        const rpc = async () => ({ ready: true });
        if (name === 'connect') return api.connectPlaywright(binding, rpc);
        if (name === 'connected') return api.playwrightReady(binding, rpc);
        if (name === 'revision') return api.pageRevision(binding);
        if (api.isWriteTool(name)) args.waitForText = [];
        if (api.isActivationTool(name)) Object.assign(args, { externalEffect: false, confirmBeforeAction: false });
        const result = await api.executeAction(binding, name, args, rpc, null, undefined, undefined, !masked);
        if (result.image) {
          const bitmap = await createImageBitmap(await (await fetch(result.image)).blob());
          const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
          result.data.centerPixel = at(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2));
          result.data.embeddedPixel = at(100, 295);
          bitmap.close();
        }
        return result.data;
      } catch (error) {
        return { error: error.code ?? 'unknown', message: error.message };
      }
    }, [binding, name, args, masked]);
    const obs = await invoke('dom_observe');
    assert.ok(obs.controls, JSON.stringify(obs));
    const ref = name => {
      const control = obs.controls.find(c => c.label === name);
      assert.ok(control && !control.blocked, JSON.stringify(obs.controls));
      return control.ref;
    };
    assert.match(obs.text, /Frame text/);
    assert.match(obs.text, /Shadow text/);
    assert.doesNotMatch(JSON.stringify(obs), /fixture-password|fixture-shadow-secret|Opaque control/);
    for (const query of ['Frame text', 'Shadow text']) {
      const hits = await invoke('dom_find', { query, role: 'content', offset: 0 });
      assert.equal(hits.total, 1, JSON.stringify(hits));
      const match = await invoke('dom_read', { kind: 'match', source: hits.matches[0].match, offset: 0 });
      assert.equal(match.text.trim(), query);
    }
    const value = await invoke('dom_read', { kind: 'value', source: ref('Inner field'), offset: 0 });
    assert.equal(value.text, '');
    assert.ok(ref('Print'));
    const rev = await invoke('revision');
    await p.evaluate(() => { document.querySelector('#host').shadowRoot.firstChild.data += '!'; });
    assert.notEqual(await invoke('revision'), rev);
    for (const name of ['One', 'Two', 'Three'])
      assert.equal((await invoke('dom_click', { ref: ref(name) })).dispatched, true, name);
    assert.equal(await p.locator('#host').locator('[data-clicked]').count(), 1);
    assert.equal(await p.frameLocator('#frame').locator('[data-clicked]').count(), 2);
    const fill = await invoke('dom_fill', { ref: ref('Inner field'), value: 'ok', mode: 'replace' });
    assert.equal(fill.dispatched, true, JSON.stringify(fill));
    assert.equal(await p.frameLocator('#frame').locator('[aria-label]').inputValue(), 'ok');
    await p.evaluate(() => { document.querySelector('#cover').hidden = false; });
    assert.equal((await invoke('dom_click', { ref: ref('Two') })).error, 'needs_observation');
    await p.evaluate(() => { document.querySelector('#cover').hidden = true; });
    await invoke('connect');
    const full = await invoke('cdp_screenshot', {}, true);
    assert.ok(full.snapshot, JSON.stringify(full));
    assert.ok(full.embeddedPixel.every(c => Math.abs(c - 41) < 5), JSON.stringify(full));
    assert.equal(await invoke('connected'), true);
    const click = (snapshot, x, y) => invoke('cdp_click', { snapshot, x, y });
    assert.equal((await click(full.snapshot, 100, 290)).error, 'needs_observation');
    const nested = await invoke('cdp_inspect_control', { ref: ref('Three') });
    assert.ok(nested.snapshot, JSON.stringify(nested));
    await p.frameLocator('#frame').getByText('Three').evaluate(b => { b.onclick = e => { b.value = e.isTrusted ? 'trusted' : ''; }; });
    const nestedClick = await click(nested.snapshot, nested.imageWidth / 2, nested.imageHeight / 2);
    assert.ok(nestedClick.dispatched, JSON.stringify(nestedClick));
    assert.equal(await p.frameLocator('#frame').getByText('Three').evaluate(b => b.value), 'trusted');
    const crop = await invoke('cdp_crop', { x: 345, y: 12, width: 90, height: 32 });
    assert.ok(crop.snapshot && crop.imageWidth >= 170, JSON.stringify(crop));
    assert.ok(crop.centerPixel[1] > 180, JSON.stringify(crop));
    assert.equal((await click(crop.snapshot, 90, 32)).dispatched, true);
    assert.equal((await invoke('cdp_crop', { x: 10, y: 30, width: 99999, height: 1 })).error, 'needs_observation');
    const segment = (target, top) => invoke('cdp_segment', { target, top, overlap: 20 });
    const inner = obs.scrollAreas.find(a => a.label === 'Scrollable');
    const first = await segment(inner.target, 0);
    assert.equal(first.segment?.nextTop, 100, JSON.stringify(first));
    assert.equal(first.segment.clipped, false);
    const next = await segment(inner.target, first.segment.nextTop);
    assert.equal(next.segment.top, 100);
    assert.notDeepEqual(first.centerPixel, next.centerPixel);
    const last = await segment(inner.target, inner.max);
    assert.equal(last.segment.nextTop, null);
    assert.equal(last.segment.atBottom, true);
    await p.locator('#panel').evaluate(el => { el.style.top = '-35px'; });
    const clipped = await segment(inner.target, 0);
    assert.equal(clipped.segment.clipped, true);
    await p.locator('#panel').evaluate(el => { el.style.top = ''; });
    const top = await segment('document', 0);
    const lower = await segment('document', top.segment.nextTop);
    assert.equal(lower.segment.top, top.segment.nextTop);
    const afterScroll = await invoke('dom_observe');
    assert.ok(afterScroll.controls.some(c => c.label === 'New page control'));
    const hover = await invoke('cdp_hover', { snapshot: lower.snapshot, x: 12, y: 32 });
    assert.ok(hover.dispatched, JSON.stringify(hover));
    await segment('document', 0);
    await p.locator('#frame').evaluate(el => { el.style.transform = 'rotate(5deg)'; });
    const rotated = await invoke('cdp_crop', { x: 15, y: 90, width: 50, height: 40 }, true);
    assert.ok(rotated.centerPixel.every(c => Math.abs(c - 41) < 5), JSON.stringify(rotated));
    assert.equal((await click(rotated.snapshot, 40, 30)).error, 'needs_observation');
    await p.evaluate(() => { document.querySelector('#frame').srcdoc = '<button>Two</button>'; });
    await p.frameLocator('#frame').getByText('Two', { exact: true }).waitFor();
    assert.equal((await invoke('dom_click', { ref: ref('Two') })).error, 'needs_observation');
    console.log('Nested controls and screenshots passed: open shadow, same-origin and opaque frames, crops, masks, segment continuation.');
  } finally {
    if (binding) await worker.evaluate(b => api.releaseBrowser(b, async () => ({})), binding);
    await p.close();
    await page.bringToFront();
  }
}
