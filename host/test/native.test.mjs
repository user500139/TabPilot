import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameReader, frame } from '../dist/framing.js';
import { Bridge, isBridgeApproval } from '../dist/bridge.js';

test('approval only targets the official extension and its local relay', () => {
  const approve = new URL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html');
  approve.searchParams.set('mcpRelayUrl', 'ws://[::1]:61234/extension/abc');
  assert.ok(isBridgeApproval(approve.href));
  assert.equal(isBridgeApproval(approve.href.replace('connect.html', 'manage.html')), false);
  assert.equal(
    isBridgeApproval(approve.href.replace('mmlmfjhmonkocbjadbfplnigmagldckm', 'a'.repeat(32))),
    false,
  );
  assert.equal(isBridgeApproval(approve.href + '&token=skip-approval'), false);
  approve.searchParams.set('mcpRelayUrl', 'wss://example.org/extension/abc');
  assert.equal(isBridgeApproval(approve.href), false);
});

test('native messaging reads partial headers, split UTF-8 and multiple frames', () => {
  const values = [
    { id: 1, text: '你好' },
    { id: 2, image: 'x'.repeat(175_000) },
  ];
  const data = Buffer.concat(values.map(frame));
  const reader = new FrameReader(),
    messages = [];
  for (let pos = 0; pos < data.length; pos += 31)
    reader.push(data.subarray(pos, pos + 31), (msg) => messages.push(msg));
  assert.deepEqual(messages, values);
  assert.throws(() => reader.push(Buffer.alloc(4, 255), () => {}), { code: 'FRAME_SIZE' });
  assert.throws(() => frame('x'.repeat(1024 * 1024)), { code: 'FRAME_SIZE' });
});

const args = { tabId: 21, origin: 'https://example.org', marker: 'doc-91', ref: 'ref-18', op: 'click' };
const read = (state) => ({
  content: [{ type: 'text', text: '### Result\n"' + state + '"\n### Page\n- title' }],
});

const documentProbe = (tool, payload) => tool === 'browser_evaluate' && payload.function.includes('"TABPILOT_DOCUMENT"');

test('passive preflight and actions never start a bridge; a new connection needs the exact target', async () => {
  let opened = 0, stale = false;
  const bridge = new Bridge(async () => {
    opened++;
    return { call: async () => read(stale ? 'TABPILOT_WRONG_DOCUMENT' : 'TABPILOT_DOCUMENT'), close: async () => {} };
  });
  assert.deepEqual(await bridge.status(args), { ready: false });
  await assert.rejects(bridge.action(args), { code: 'BRIDGE_UNAVAILABLE' });
  assert.equal(opened, 0);
  assert.deepEqual(await bridge.connect(args), { ready: true });
  assert.deepEqual(await bridge.status({ ...args, tabId: 2 }), { ready: false });
  assert.deepEqual(await bridge.status(args), { ready: true });
  stale = true;
  assert.deepEqual(await bridge.status(args), { ready: false });
  await assert.rejects(bridge.action(args), { code: 'BRIDGE_UNAVAILABLE' });
  assert.equal(opened, 1);
  stale = false;
  await bridge.connect(args);
  assert.equal(opened, 2);
  await bridge.release();
});

test('Playwright only emits a scoped click after validating the current document', async () => {
  const traces = [];
  const bridge = new Bridge(async () => ({
    call: async (tool, payload) => {
      if (documentProbe(tool, payload)) return read('TABPILOT_DOCUMENT');
      traces.push([tool, payload]);
      return read('TABPILOT_READY');
    },
    close: async () => {},
  }));
  await bridge.connect(args);
  assert.deepEqual(await bridge.action(args), { dispatched: true });
  assert.deepEqual(traces[1], [
    'browser_click',
    { target: 'html[data-tabpilot-document="doc-91"] [data-tabpilot-ref="ref-18"]' },
  ]);
  assert.deepEqual(await bridge.release('other'), { released: false });
  assert.deepEqual(await bridge.release('doc-91'), { released: true });
  await assert.rejects(bridge.action({ ...args, ref: 'a" b' }), { code: 'INVALID_PARAMS' });
});

test('wrong page is rejected before dispatch; click connection loss is outcome unknown', async () => {
  const traces = [];
  const wrong = new Bridge(async () => ({
    call: async (tool, payload) => {
      if (documentProbe(tool, payload)) return read('TABPILOT_DOCUMENT');
      traces.push(tool);
      return read('TABPILOT_WRONG_DOCUMENT');
    },
    close: async () => {},
  }));
  await wrong.connect(args);
  await assert.rejects(wrong.action(args), { code: 'WRONG_DOCUMENT' });
  assert.deepEqual(traces, ['browser_evaluate']);
  const unknown = new Bridge(async () => ({
    call: async (tool, payload) => {
      if (documentProbe(tool, payload)) return read('TABPILOT_DOCUMENT');
      if (tool === 'browser_click') throw new Error('disconnect');
      return read('TABPILOT_READY');
    },
    close: async () => {},
  }));
  await unknown.connect(args);
  await assert.rejects(unknown.action(args), { code: 'OUTCOME_UNKNOWN' });
});

test('release cancels a pending read before the subsequent click; other requests cannot interleave', async () => {
  let readStarted, finishRead;
  const started = new Promise((resolve) => (readStarted = resolve));
  const pendingRead = new Promise((resolve) => (finishRead = resolve));
  const calls = [];
  const bridge = new Bridge(async () => ({
    call: async (tool, payload) => {
      if (documentProbe(tool, payload)) return read('TABPILOT_DOCUMENT');
      calls.push(tool);
      readStarted();
      return pendingRead;
    },
    close: async () => {},
  }));
  await bridge.connect(args);
  const pending = bridge.action(args);
  await started;
  await assert.rejects(bridge.action(args), { code: 'BRIDGE_BUSY' });
  await bridge.release(args.marker);
  finishRead(read('TABPILOT_READY'));
  await assert.rejects(pending, { code: 'BRIDGE_STOPPED' });
  assert.deepEqual(calls, ['browser_evaluate']);
});

test('a cancelled replacement never starts its client while the previous bridge is closing', async () => {
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const opened = [];
  const next = { ...args, tabId: 22, marker: 'doc-92' };
  const bridge = new Bridge(async ({ marker }) => {
    opened.push(marker);
    return {
      call: async () => read('TABPILOT_DOCUMENT'),
      async close() {
        closing.resolve();
        await closed.promise;
      },
    };
  });
  await bridge.connect(args);
  const connecting = bridge.connect(next);
  await closing.promise;
  assert.equal(bridge.isCurrent(args.marker), false);
  assert.deepEqual(await bridge.release('unrelated'), { released: false });
  const cancelled = await bridge.release(next.marker);
  closed.resolve();
  await assert.rejects(connecting, { code: 'BRIDGE_STOPPED' });
  assert.deepEqual(cancelled, { released: true });
  assert.deepEqual(opened, [args.marker]);
  assert.equal(bridge.isCurrent(next.marker), false);
  assert.deepEqual(await bridge.status(next), { ready: false });
  assert.deepEqual(await bridge.connect(next), { ready: true });
  await bridge.release();
});

test('cancelling a reconnect during its document probe does not restart approval', async () => {
  const probing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let opened = 0, calls = 0;
  const bridge = new Bridge(async () => {
    opened++;
    return {
      async call() {
        if (++calls === 2) {
          probing.resolve();
          await finish.promise;
        }
        return read('TABPILOT_DOCUMENT');
      },
      async close() {},
    };
  });
  await bridge.connect(args);
  const reconnect = bridge.connect(args);
  await probing.promise;
  await bridge.release(args.marker);
  finish.resolve();
  await assert.rejects(reconnect, { code: 'BRIDGE_STOPPED' });
  assert.equal(opened, 1);
  assert.equal(bridge.isCurrent(args.marker), false);
});

test('Native Messaging survives restart, recovers interrupted runs and chunks large Pi transcripts', async t => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { once } = await import('node:events');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { PiHistory } = await import('../dist/history.js');
  const root = await mkdtemp(path.join(tmpdir(),'tab-pilot-host-'));
  t.after(()=>rm(root,{recursive:true, force:true}));
  const profile = crypto.randomUUID();
  const db = new PiHistory(root,profile);
  const {id} = db.createConversation();
  const original = '中文🙂"'.repeat(2500);
  for (let i=0;i<50;i++) {
    const run = db.startRun(id,original);
    db.finishWithReply(run.id,'已收到',{status:'completed'});
  }
  db.startRun(id,'中断');
  const child = spawn(process.execPath,['host/dist/native.js'],{env:{ ...process.env, TAB_PILOT_CONFIG_DIR:root }});
  t.after(()=>{ if (child.exitCode === null) child.kill(); });
  const reader = new FrameReader();
  const replies = [], pieces = new Map();
  const done = Promise.withResolvers();
  child.stdout.on('data',data => reader.push(data, msg=>{
    if (msg.chunk) {
      if (!pieces.has(msg.id)) pieces.set(msg.id,[]);
      pieces.get(msg.id).push(msg.chunk);
      if (!msg.more) msg.result = JSON.parse(pieces.get(msg.id).join(''));
    }
    if (!msg.more) replies.push(msg);
    if (replies.length===2) done.resolve();
  }));
  for (const name of ['listMessages','listRuns']) child.stdin.write(frame({
    id:name,method:'pi.history',params:{name,args:[id],profile},
  }));
  const timeout = setTimeout(()=>done.reject(Error('native host timeout')),10000);
  try { await done.promise; } finally { clearTimeout(timeout); }
  const exit = once(child,'exit');
  child.stdin.end();
  assert.equal((await exit)[0],0);
  assert.ok(pieces.get('listMessages').length>1);
  const messages = replies.find(r=>r.id==='listMessages').result;
  assert.equal(messages.length,101);
  assert.equal(messages[0].text,original);
  assert.equal(replies.find(r=>r.id==='listRuns').result.at(-1).status,'paused');
});
