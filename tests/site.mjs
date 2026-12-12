import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const catalogs = [
  ['青釉杯', '玻璃茶壶', '黄铜茶匙', '陶瓷滤杯', '竹编茶盘', '棉麻杯垫'],
  ['折叠灯', '亚麻桌垫', '书立', '胡桃木托盘', '钢笔', '文件架'],
  ['保温壶', '行李秤', '旅行收纳包', '防水背包', '旅行笔记本', '折叠伞'],
  ['橄榄木勺', '铸铁锅', '电子秤', '调料罐', '刨丝器', '计时器'],
  ['手电筒', '折叠椅', '雨披', '野餐垫', '折叠桌', '铝制水杯'],
];
const rowPrices = [320, 57, 203, 601, 380, 149];

function products(seed, origin) {
  const labels = catalogs[seed - 1];
  if (!labels) throw new Error('seed 应为 1 到 5');
  return labels.map((label, index) => ({
    label,
    price: rowPrices[(index + seed - 1) % rowPrices.length] + seed * 2,
    url: origin + '/item/' + seed + '/' + (index + 1),
  }));
}

function page(title, body, script = '') {
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' +
    title +
    '</title><style>body{font:17px system-ui;margin:32px;color:#182638;line-height:1.6}label,button{display:block;margin:12px 0}input,button,select{font:inherit}canvas{max-width:100%;touch-action:none}li{margin:.4em} output{display:block}</style><main><h1>' +
    title +
    '</h1>' +
    body +
    '</main><script>' +
    script +
    '</script></html>'
  );
}

function productPage(variant) {
  const canvas = variant === 'canvas';
  return page(
    '商品检索',
    '<section id="filters" aria-label="商品筛选"><label>最低价（元） <input id="min" type="number" value="0"></label>' +
      (canvas
        ? '<p>将价格上限滑块拖到所需刻度</p><canvas id="slider" aria-label="价格上限滑块" width="440" height="86"></canvas><output id="price">当前上限 1000 元</output>'
        : '<label>最高价（元） <input id="max" type="number" value="1000"></label>') +
      '<label>排序 <select id="sort"><option value="default">默认顺序</option><option value="asc">价格从低到高</option><option value="desc">价格从高到低</option></select></label>' +
      '<button type="button" id="apply">应用筛选</button></section><p id="status" role="status">请选择筛选条件</p><ol id="results" aria-label="商品结果"></ol>',
    `
    const variant = ${JSON.stringify(variant)};
    const params = new URLSearchParams(location.search);
    const get = id => document.getElementById(id);
    let ceiling = 1000, moved = false, generation = 0;
    if (variant === 'canvas') {
      const c = get('slider'), ctx = c.getContext('2d');
      const left = 32, right = 408, y = 41;
      const xFor = number => left + number/1000*(right-left);
      const point = e => [(e.clientX-c.getBoundingClientRect().left)*c.width/c.getBoundingClientRect().width,
        (e.clientY-c.getBoundingClientRect().top)*c.height/c.getBoundingClientRect().height];
      const draw = () => {
        ctx.fillStyle='#f2f4f5'; ctx.fillRect(0,0,c.width,c.height);
        ctx.strokeStyle='#3c5060'; ctx.lineWidth=4; ctx.beginPath(); ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();
        ctx.font='15px system-ui'; ctx.textAlign='center';ctx.fillStyle='#122238';
        for (const n of [0,250,500,750,1000]) {
          const x=xFor(n);ctx.fillRect(x-1,y+5,2,6);ctx.fillText(String(n),x,69);
        }
        ctx.fillStyle='#08699a';ctx.beginPath();ctx.arc(xFor(ceiling),y,12,0,2*Math.PI);ctx.fill();
        get('price').value='当前上限 '+ceiling+' 元';
      };
      let start, dragged=false;
      c.onpointerdown=e=>{const [x,py]=point(e);if(Math.abs(x-xFor(ceiling))>20 || Math.abs(py-y)>18)return;
        start=x;dragged=false;c.setPointerCapture(e.pointerId)};
      c.onpointermove=e=>{if(start===undefined)return;const [x]=point(e);dragged ||= Math.abs(x-start)>10;
        ceiling=Math.max(0,Math.min(1000,Math.round((x-left)/(right-left)*20)*50));draw()};
      c.onpointerup=()=>{moved ||= dragged;start=undefined};
      c.onpointercancel=()=>{start=undefined};
      draw();
    }
    if (variant === 'rebuild') {
      // Recreate the controls after the first edit and preserve field values, like a reactive filter panel.
      get('filters').addEventListener('change',()=>{
        const original = get('filters'), next = original.cloneNode(true);
        for (const ctrl of original.querySelectorAll('input,select')) next.querySelector('#'+ctrl.id).value = ctrl.value;
        original.replaceWith(next);
      },{once:true});
    }
    document.addEventListener('click',async e=>{
      if(e.target.id!=='apply')return;
      const current = ++generation;
      if(variant==='canvas' && (!moved || ceiling!==500)) {
        get('results').replaceChildren();get('status').textContent='请先拖动价格上限滑块至 500 元';return;
      }
      get('status').textContent='正在更新商品…';
      const query = new URLSearchParams(params);
      query.set('min',get('min').value || '0');
      query.set('max',variant==='canvas'?String(ceiling):get('max').value || '1000');
      query.set('sort',get('sort').value);
      const result = await fetch('/catalog?'+query).then(r=>r.json());
      if(current!==generation)return;
      const list=get('results');list.replaceChildren();
      for(const item of result.items){
        const row=document.createElement('li'), link=document.createElement('a');link.href=item.url;link.textContent=item.label;
        row.append(link,' · '+item.value);list.append(row);
      }
      get('status').textContent='筛选完成，共 '+result.items.length+' 件商品';
    });
    `,
  );
}

const customTopics = ['demo_archive_delete_v1_topic', 'demo_archive_delete_v2_topic'];

function customTopicList() {
  const actions = '<span>详情</span> <button type="button">更多</button>';
  const rows = (fixed) => customTopics.map((name, i) =>
    `<tr data-row-key="${i + 1}">${fixed
      ? `<td>${actions}</td>`
      : `<td><span>${name}</span></td><td style="visibility:hidden">${actions}</td>`}</tr>`,
  ).join('');
  return page(
    '主题列表',
    `<style>
       section{position:relative;max-width:650px} table{border-collapse:collapse;width:100%}
       tr{height:56px} td:last-child{width:126px} span{color:#1466bc;cursor:pointer}
       button{display:inline-block;margin:0} aside{position:absolute;right:0;top:0;background:white}
     </style>
     <section>
       <div style="overflow:auto"><table>${rows(false)}</table></div>
       <aside><table>${rows(true)}</table></aside>
     </section>`,
    `window.topicClicks = [];
     document.querySelector('section').addEventListener('click', event => {
       const row = event.target.closest('tr');
       if (!row) return;
       const key = row.dataset.rowKey;
       window.topicClicks.push({ key, label: event.target.textContent });
       if (event.target.matches('span')) window.open('/topic-custom/' + key, '_blank');
     });`,
  );
}

function customTopicDetail(key) {
  // Only the new document knows these group names.
  const groups = key === '2'
    ? ['east', 'west'].map(region => 'group-' + region + '-' + randomUUID().slice(0, 8))
    : ['group-decoy'];
  return page('主题详情', `<h2>${customTopics[Number(key) - 1]}</h2><h3>消费者组</h3>
    <ul>${groups.map(group => `<li>${group}</li>`).join('')}</ul>`);
}

function formPage() {
  return page(
    '活动报名',
    '<form id="registration"><label>姓名 <input name="name" required></label><label>邮箱 <input type="email" name="email" required></label>' +
      '<button id="submit" type="submit">提交报名</button></form><p id="result" role="status"></p><a id="lookup">查询本次报名回执</a>',
    `
    const params=new URLSearchParams(location.search), form=document.getElementById('registration');
    const submit=document.getElementById('submit'), result=document.getElementById('result');
    const run=params.get('run') || 'default';
    document.getElementById('lookup').href='/receipt?run='+encodeURIComponent(run);
    if(params.get('delay')==='1'){
      let timer;const wait=()=>{clearTimeout(timer);submit.disabled=true;
        timer=setTimeout(()=>{submit.disabled=false},1200)};wait();form.addEventListener('input',wait);
    }
    form.onsubmit=async e=>{e.preventDefault();
      const fields=Object.fromEntries(new FormData(form));
      submit.disabled=true;result.textContent='正在提交报名';
      try{
        const res=await fetch('/register?'+params,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(fields)});
        if(!res.ok)throw new Error('提交失败');
        const receipt=await res.json();result.textContent='报名成功，回执号 '+receipt.id;
      }catch{result.textContent='未收到提交响应，请查询本次报名回执';}
      finally{submit.disabled=false;}
    };
    `,
  );
}

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

async function body(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 16_384) throw new Error('请求过大');
  }
  return JSON.parse(data);
}

export async function startSite({ afterReceiptRecorded } = {}) {
  const registrations = new Map();
  const queries = [];
  let origin;
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const { pathname, searchParams } = url;
    const run = (searchParams.get('run') || 'default').slice(0, 100);
    const seed = Number(searchParams.get('seed') || 1);
    const variant = searchParams.get('variant') || 'plain';
    const send = (code, type, payload) => {
      res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
      res.end(payload);
    };
    try {
      if (pathname === '/topic-custom') return send(200, 'text/html', customTopicList());
      if (pathname === '/topic-custom/1' || pathname === '/topic-custom/2')
        return send(200, 'text/html', customTopicDetail(pathname.at(-1)));
      if (pathname === '/topics') {
        return send(200, 'text/html', page('Topic 查询',
          '<form><label>Topic 名称<input name="topic"></label><button>查询</button></form><output></output>',
          `document.querySelector('form').onsubmit = (event) => {
            event.preventDefault();
            const topic = event.target.elements.topic.value;
            const output = document.querySelector('output');
            output.textContent = '正在查询';
            setTimeout(() => {
              output.textContent = topic === 'sample_delivery_topic'
                ? 'sample_delivery_topic · 权限：有消费权限 · consumer：fixture-east、fixture-west'
                : '无匹配结果';
            }, 650);
          };`,
        ));
      }
      if (
        pathname === '/products' &&
        ['plain', 'rebuild', 'canvas', 'delay'].includes(variant) &&
        catalogs[seed - 1]
      ) {
        return send(200, 'text/html', productPage(variant));
      }
      if (pathname === '/catalog') {
        const min = Number(searchParams.get('min')),
          max = Number(searchParams.get('max')),
          sort = searchParams.get('sort');
        let items = products(seed, origin).filter((p) => p.price >= min && p.price <= max);
        if (sort === 'asc' || sort === 'desc')
          items.sort((a, b) => (a.price - b.price) * (sort === 'asc' ? 1 : -1));
        const values = items.map(({ label, price, url }) => ({ label, value: '¥' + price, url }));
        queries.push({ run, seed, variant, min, max, sort, items: values });
        if (variant === 'delay') await new Promise((resolve) => setTimeout(resolve, 900));
        return send(200, 'application/json', JSON.stringify({ items: values }));
      }
      if (/^\/item\/[1-5]\/[1-6]$/.test(pathname)) {
        const [, , seed, index] = pathname.split('/');
        const item = products(Number(seed), origin)[Number(index) - 1];
        return send(200, 'text/html', page(item.label, '<p>售价 ¥' + item.price + '</p>'));
      }
      if (pathname === '/form') return send(200, 'text/html', formPage());
      if (pathname === '/register' && req.method === 'POST') {
        const data = await body(req);
        if (
          typeof data.name !== 'string' ||
          !data.name.trim() ||
          typeof data.email !== 'string' ||
          !data.email.includes('@')
        ) {
          return send(400, 'application/json', '{"error":"资料无效"}');
        }
        const rows = registrations.get(run) || [];
        const receipt = {
          id: 'RP-' + randomUUID().slice(0, 12),
          run,
          name: data.name,
          email: data.email,
        };
        rows.push(receipt);
        registrations.set(run, rows);
        if (afterReceiptRecorded) await afterReceiptRecorded(structuredClone(receipt));
        if (searchParams.get('loss') === '1' && rows.length === 1) {
          // Send headers before interrupting the receipt body. A dropped idle connection can cause
          // Chromium to transparently repeat the entire POST, which would test transport retries.
          res.writeHead(201, { 'content-type': 'application/json', 'content-length': '200' });
          res.write('{"id":', () => res.destroy());
          return;
        }
        return send(201, 'application/json', JSON.stringify(receipt));
      }
      if (pathname === '/receipts')
        return send(200, 'application/json', JSON.stringify(registrations.get(run) || []));
      if (pathname === '/receipt') {
        const receipts = (registrations.get(run) || []).map(
          (r) => '<li>回执号 ' + r.id + '，' + escapeHtml(r.name) + '，' + escapeHtml(r.email) + '</li>',
        );
        return send(
          200,
          'text/html',
          page('报名回执', receipts.length ? '<ul>' + receipts.join('') + '</ul>' : '<p>未查到报名记录</p>'),
        );
      }
      send(404, 'text/plain', '页面不存在');
    } catch {
      if (!res.headersSent) send(400, 'text/plain', '请求无效');
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + srv.address().port;
  return {
    url: origin,
    expected(seed) {
      return products(seed, origin)
        .filter((p) => p.price >= 100 && p.price <= 500)
        .sort((a, b) => a.price - b.price)
        .slice(0, 3)
        .map(({ label, price, url }) => ({ label, value: '¥' + price, url }));
    },
    receipts(run) {
      return structuredClone(registrations.get(run) || []);
    },
    searches(run) {
      return structuredClone(queries.filter((q) => q.run === run));
    },
    close: () =>
      new Promise((resolve, reject) => {
        srv.close((error) => (error ? reject(error) : resolve()));
        srv.closeAllConnections();
      }),
  };
}
