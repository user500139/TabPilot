import assert from 'node:assert/strict';
import { scanPages } from './list-scan.mjs';

// The final three pages include both qualifying groups and groups with
// exactly two details, so a partial scan or an inclusive filter must fail.
export function catalog(count = 2696) {
  const groups = Array.from({ length: count }, (_, i) => {
    const page = Math.floor(i / 100) + 1, row = i % 100;
    const rows = page === 1 ? 250 : page === 24 ? 233 : page <= 6 ? 232 : 231;
    const hits = page === 1 ? 1 : page <= 9 ? 3 : page <= 24 ? 2 : 1;
    const pairs = rows - 200 - 2 * hits + (page === 1 ? 5 : 0);
    const details = page === 1 && row < 3 ? Number(row === 0) : row >= 100 - hits ? 3 : row < pairs ? 2 : 1;
    return { key: 'TEST-' + String(i + 1).padStart(4, '0'), details };
  });
  if (count > 2400) groups.at(-1).details = 4;
  return groups;
}

export function renderCatalog({ groups, native = false, delay = 0 }) {
  const sizes = [10, 20, 50, 100];
  let size = 10, page = 1;
  document.title = '样品列表';
  document.body.innerHTML = `
    <style>
      body { margin:0; min-height:0; font:14px sans-serif }
      td { height:50px; padding:0 }
      table { border-spacing:0; width:100%; text-align:center }
      nav { padding:20px }
      ul { background:white; position:fixed; bottom:50px; left:120px; padding:10px }
      li { cursor:pointer; padding:8px }
    </style>
    <h2>样品列表</h2>
    <table><thead><tr><th>展区名称</th><th>品牌名称</th><th>样品密钥</th><th>样品名称</th>
      <th>样品类型</th><th>检测状态</th><th>展示状态</th><th>检测项目</th></tr></thead><tbody></tbody></table>
    <nav><span>共 ${groups.length} 条数据</span>
      ${native ? '<select aria-label="Rows per page">' + sizes.map(n => '<option>' + n + '</option>').join('') + '</select>'
        : '<input readonly placeholder="请选择">'}
      <span aria-current="page"></span><button>Next page</button>
    </nav>`;
  window.visits = [];
  const picker = document.querySelector('nav select,nav input');
  const next = document.querySelector('nav button');
  function draw() {
    history.replaceState(null, '', '?pageSize=' + size + '&current=' + page);
    picker.value = native ? size : size + ' 条/页';
    document.querySelector('nav [aria-current]').textContent = page;
    next.disabled = page * size >= groups.length;
    const start = (page - 1) * size;
    const entries = groups.slice(start, start + size);
    const update = () => {
      window.visits.push([size, page]);
      document.querySelector('tbody').innerHTML = entries.map(({ key, details }) => {
        const columns = ['一号', '示例', key, '展示灯', '灯具', '已检测', '在展']
          .map(v => '<td rowspan="' + (details + 1) + '">' + v + '</td>').join('');
        return Array.from({ length: details + 1 }, (_, i) => '<tr>' + (i ? '' : columns) +
          '<td>' + (i === details ? '编辑' : '项目' + (i + 1)) + '</td></tr>').join('');
      }).join('');
      scrollTo(0, 0);
    };
    if (delay && window.visits.length) setTimeout(update, delay);
    else update();
  }
  function resize(n) { size = n; page = 1; draw(); }
  if (native) picker.onchange = () => resize(+picker.value);
  else picker.onclick = () => {
    const menu = document.createElement('ul');
    for (const n of sizes) {
      const option = document.createElement('li');
      option.textContent = n + ' 条/页';
      option.onclick = () => { menu.remove(); resize(n); };
      menu.append(option);
    }
    document.body.append(menu);
  };
  next.onclick = () => { page++; draw(); };
  draw();
}

export async function checkScanCapacity({ p, worker, invoke, ok }) {
  const tab = await p.context().newPage();
  try {
    for (const native of [false, true]) {
      await tab.goto(new URL('/catalog', p.url()).href);
      const groups = catalog(!native && process.env.TAB_PILOT_LONG_SCAN ? 2696 : 216);
      const pages = Math.ceil(groups.length / 100);
      await tab.evaluate(renderCatalog, { groups, native, delay: native ? 450 : 0 });
      const binding = await worker.evaluate(async url =>
        api.bindTab((await chrome.tabs.query({ url, active: true }))[0].id), tab.url());
      const page = await ok(invoke('observe', binding));
      assert.equal(page.pagination?.pageSize?.value, 10);
      assert.equal(page.pagination?.total, groups.length);
      assert.equal(page.pagination?.pageSize?.ref, undefined);
      const query = { columns: ['样品密钥'], keyColumn: 0, filterColumn: 8, operator: 'not_equals',
        value: '编辑', minOccurrences: 3, limit: 50 };
      const replies = await scanPages(worker, binding, 1, [
        { ...query, mode: 'scroll', scrollTarget: 'document' },
        ...Array(6).fill({ ...query, mode: 'both' }),
      ]);
      const batches = replies.map(r => r.data);
      assert.deepEqual(batches[0]?.resize, { from: 10, to: 100 }, JSON.stringify(replies).slice(0, 550));
      // One scroll to the picker, one or two selection actions, one
      // reveal per footer and one click per transition.
      assert.ok(batches.reduce((n, batch) => n + batch.steps, 0) <= 2 * pages + 2);
      assert.equal(batches.at(-1).complete, true, JSON.stringify(batches.at(-1)).slice(0, 650));
      assert.deepEqual(await tab.evaluate(() => window.visits),
        [[10, 1], ...Array.from({ length: pages }, (_, i) => [100, i + 1])]);
      assert.deepEqual(batches.flatMap(d => d.rows.map(r => r.cells[0])),
        groups.filter(g => g.details > 2).map(g => g.key));
      assert.equal(batches.at(-1).coverage.scanned, groups.reduce((n, g) => n + g.details + 1, 0));
    }
    const read = await worker.evaluate(async url =>
      api.bindTab((await chrome.tabs.query({ url, active: true }))[0].id), tab.url());
    const picker = async () => (await ok(invoke('observe', read))).pagination?.pageSize;
    await tab.evaluate(() => {
      const select = document.querySelector('select');
      select.insertAdjacentHTML('beforeend', '<option disabled>200</option><option value="-1">All</option>');
    });
    assert.deepEqual((await picker()).options.map(o => o.size), [10, 20, 50, 100]);
    await tab.evaluate(() => document.querySelector('select').removeAttribute('aria-label'));
    assert.equal(await picker(), undefined, 'bare business numbers');
    await tab.evaluate(() => {
      const select = document.querySelector('select');
      select.setAttribute('aria-label', 'Page size');
      select.after(select.cloneNode(true));
    });
    assert.equal(await picker(), undefined, 'ambiguous pickers');
    await tab.evaluate(() => {
      document.querySelector('select').remove();
      document.querySelector('select').setAttribute('form', 'other');
    });
    assert.equal(await picker(), undefined, 'form-associated field');
  } finally {
    await tab.close();
    await p.bringToFront();
  }
}
