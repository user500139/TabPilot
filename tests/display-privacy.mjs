import assert from 'node:assert/strict';

// Only synthetic values on the adapter's isolated loopback fixture.
export async function checkDisplayPrivacy({ p, binding, invoke, ok }) {
  const observe = () => ok(invoke('observe', binding));
  const title = await p.title();
  await p.evaluate(() => {
    const view = document.createElement('section');
    view.id = 'privacy-fixture';
    view.style.cssText = 'position:fixed;inset:0;background:white;z-index:10000;font:12px/14px sans-serif';
    const long = 'fake-long-' + 'x'.repeat(400);
    document.title = 'a'.repeat(160) + long;
    view.innerHTML = `
      <main aria-label="设置" style="height:45px;overflow:auto;line-height:20px">
        <div style="height:100px">SSO SECRET:</div><div>fake-scrolled-321</div><div>UAC 未启用</div>
      </main>
      <pre aria-label="日志" style="height:40px;overflow:auto;line-height:20px;margin:0">API key:\nfake-clipped-123\n后续结果</pre>
      <div>SSO 鉴权：启用</div>
      <div><span>SSO SECRET:</span></div><div><code>fake-static-123</code></div>
      <span>访问令牌</span>：<span>fake-token-456</span>
      <div>Client_Secret = fake-inline-789</div>
      <pre>API Key:\nfake-line-987\n签名：未启用</pre>
      <div>SSO SECRET：-</div><div>公开状态：已发布</div>
      <table><tr><th>私钥</th><td>fake-table-321</td><td><button>详情</button></td></tr></table>
      <table><tr><th>应用</th><th>API_KEY</th></tr>
        <tr><td>甲</td><td>fake-column-1</td></tr><tr><td>乙</td><td>fake-column-2</td></tr></table>
      <div><span>密码</span><span>` + long + `</span></div>
      <button aria-label="摘要 fake-static-123">摘要</button>
      <input aria-label="预览" value="` + long + `">
      <select><option value="` + long + `">` + long + `</option></select>
      <ul><li><a href="/normal">详情页</a>fake-inline-789</li></ul>
      <a href="/not-public?ticket=fake-param-321">查看 /not-public?ticket=fake-param-321</a>
      <a href="/fake-static-123">私有链接</a>`;
    document.body.prepend(view);
  });
  try {
    const initial = await observe();
    assert.doesNotMatch(JSON.stringify(initial), /fake-/);
    assert.match(initial.text, /SSO 鉴权：启用/);
    assert.match(initial.text, /SSO SECRET:\n\[已隐藏\]/);
    assert.match(initial.text, /签名：未启用/);
    assert.match(initial.text, /公开状态：已发布/);
    assert.match(initial.controls.find(c => c.label === '详情').rowHint, /\[已隐藏\]/);
    assert.ok(initial.controls.some(c => c.label === '摘要 [已隐藏]'));
    assert.ok(initial.controls.some(c => c.href?.endsWith('/normal')));
    assert.ok(!initial.controls.some(c => c.href?.includes('not-public')));
    await p.locator('#privacy-fixture [aria-label="设置"],#privacy-fixture [aria-label="日志"]')
      .evaluateAll(areas => areas.forEach(el => { el.scrollTop = el.scrollHeight; }));
    const after = await observe();
    assert.doesNotMatch(JSON.stringify(after), /fake-/);
    for (const [name, text] of [['设置', 'UAC 未启用'], ['日志', '后续结果']]) {
      const area = after.scrollAreas.find(a => a.label === name);
      assert.ok(area.top > 0 && area.preview.includes('[已隐藏]') && area.preview.includes(text));
    }
    console.log('PASS static field privacy, mirrors, clipped text, scroll previews and public status');
  } finally {
    await p.locator('#privacy-fixture').evaluate(el => el.remove());
    await p.evaluate(text => { document.title = text; }, title);
  }
}
