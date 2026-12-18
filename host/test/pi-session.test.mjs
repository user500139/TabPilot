import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { PiService } from '../dist/pi-session.js';
import { fixtureRoute } from '../../tests/pi-provider.mjs';

const options = {
  instructions: 'Only respond to the user.',
  tools: ['dom_observe', 'dom_click'].map((name) => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  })),
  active: ['dom_observe'],
};

function setup(t, sample, window) {
  const root = mkdtempSync(path.join(tmpdir(), 'tp-pi-'));
  const profile = crypto.randomUUID();
  const create = () => new PiService(root, profile, fixtureRoute(sample, window));
  const service = create();
  t.after(() => {
    service.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  return { service, create, root, profile };
}

test('Pi preserves the same observation and image across restart while isolating tools and profiles', async (t) => {
  const requests = [];
  const { service, create, root, profile } = setup(t, async (req) => {
    requests.push(req);
    return [{ name: 'dom_observe', id: 'read' }, { text: '已核对' }, { text: '只有 SSO 配置' }][
      requests.length - 1
    ];
  });
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '查配置').id;
  const next = await service.request('pi.next', { runId, options });
  assert.equal(next.type, 'tool');
  assert.deepEqual(
    requests[0].tools.map((t) => t.name),
    ['dom_observe'],
  );
  const page = {
    url: 'https://catalog.invalid/settings',
    text: 'SSO 配置',
    controls: [{ ref: 'r-' + 'a'.repeat(24), checked: false, value: '草稿', rect: { x: 8, y: 16, w: 90, h: 24 } }],
    scrollAreas: [{ target: 's-' + 'b'.repeat(24), top: 2040, max: 3111, height: 887 }],
  };
  const text = JSON.stringify({ page });
  const content = [
    { type: 'text', text },
    { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
  ];
  const answer = await service.request('pi.next', {
    runId,
    active: ['dom_observe', 'dom_click'],
    receipt: {
      id: next.id,
      text,
      image: 'data:image/png;base64,aGVsbG8=',
    },
  });
  assert.equal(answer.text, '已核对');
  const receipts = messages => messages.filter(m => m.role === 'toolResult').map(m => m.content);
  assert.deepEqual(receipts(requests[1].messages), [content]);
  assert.ok(requests[1].tools.some((t) => t.name === 'dom_click'));
  db.finishWithReply(runId, answer.text, { status: 'completed' });
  service.shutdown();
  const file = path.join(root, 'sessions', profile, id + '.jsonl');
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /test-private-key/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const entries = SessionManager.open(file).getEntries();
  assert.deepEqual(receipts(entries.filter(e => e.type === 'message').map(e => e.message)), [content]);
  const other = create();
  assert.equal((await other.history.listConversations())[0].id, id);
  const nextId = other.history.startRun(id, '都只有sso配置吗？').id;
  const reply = await other.request('pi.next', { runId: nextId, options });
  assert.equal(reply.text, '只有 SSO 配置');
  assert.equal(requests.length, 3);
  assert.deepEqual(receipts(requests[2].messages), [content]);
  assert.deepEqual(other.history.observation(runId, next.id), page);
  assert.match(JSON.stringify(requests[2].messages), /已核对/);
  assert.deepEqual(requests[2].tools.map(t => t.name), options.active);
  assert.throws(() => other.history.listMessages('../escape'));
  assert.throws(() => new PiService(root, crypto.randomUUID()).history.listMessages(id));
  other.shutdown();
});

test('Pi automatically compacts under context pressure and retains earlier messages in the same JSONL', async (t) => {
  const requests = [];
  const { service, create } = setup(
    t,
    async (req) => {
      requests.push(req);
      return req.tools.length ? { text: '收到', tokens: 7200 } : { text: '之前确认过 SSO。' };
    },
    8192,
  );
  const db = service.history;
  const { id } = db.createConversation();
  for (let i = 0; i < 3; i++) {
    const runId = db.startRun(id, 'SSO ' + i + ' 核对记录'.repeat(1700)).id;
    const answer = await service.request('pi.next', { runId, options });
    assert.equal(answer.type, 'answer');
    db.finishWithReply(runId, answer.text, { status: 'completed' });
  }
  const file = path.join(db.dir, id + '.jsonl');
  const manager = SessionManager.open(file);
  const entries = manager.getEntries();
  assert.ok(entries.some((e) => e.type === 'compaction' && e.summary.includes('确认过 SSO')));
  assert.ok(requests.some((r) => !r.tools.length));
  assert.equal(entries.filter((e) => e.type === 'message' && e.message.role === 'user').length, 3);
  const fresh = create();
  assert.equal(fresh.history.searchHistory(id, 'SSO 0').length, 1);
  const lastRun = fresh.history.listRuns(id).at(-1);
  const projection = fresh.history.manager(lastRun.id).buildSessionProjection();
  const summaries = projection.messages.filter(m => m.role === 'compactionSummary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].summary, entries.findLast(e => e.type === 'compaction').summary);
  fresh.shutdown();
});

test('unknown schemas and unsatisfied required fields cannot execute a browser action', async (t) => {
  const requests = [];
  const { service } = setup(t, async (req) => {
    requests.push(req);
    return requests.length === 1 ? { name: 'dom_observe', args: { extra: true } } : { text: '参数被拒绝' };
  });
  const db = service.history;
  const runId = db.startRun(db.createConversation().id, '读取').id;
  const answer = await service.request('pi.next', { runId, options });
  assert.equal(answer.type, 'answer');
  const error = requests[1].messages.find(m => m.role === 'toolResult' && m.isError);
  assert.ok(error);
  const saved = SessionManager.open(db.manager(runId).getSessionFile()).buildSessionProjection();
  assert.deepEqual(saved.messages.find(m => m.role === 'toolResult').content, error.content);
  assert.equal(db.listActions(runId).length, 0);
});

test('Pi keeps the original form arguments and field value in the same session across turns', async (t) => {
  const requests = [];
  const args = { value: 'draft-42', ref: 'r-deadbeef' };
  const { service } = setup(t, async (req) => {
    requests.push(req);
    if (requests.length === 1) return { name: 'dom_fill', args };
    return { text: '收到' };
  });
  const flags = {
    ...options,
    tools: [
      {
        name: 'dom_fill',
        description: '填写',
        parameters: {
          type: 'object',
          properties: { value: { type: 'string' }, ref: { type: 'string' } },
          required: ['value', 'ref'],
          additionalProperties: false,
        },
      },
    ],
    active: ['dom_fill'],
  };
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '填写').id;
  const next = await service.request('pi.next', { runId, options: flags });
  assert.deepEqual(next.args, args);
  const text = JSON.stringify({ summary: '完成填写', data: { observation: { field: { value: args.value } } } });
  const reply = await service.request('pi.next', {
    runId,
    active: flags.active,
    receipt: { id: next.id, text },
  });
  db.finishWithReply(runId, reply.text, { status: 'completed' });
  const saved = SessionManager.open(db.manager(runId).getSessionFile()).buildSessionProjection();
  await service.request('pi.next', { runId: db.startRun(id, '上次呢').id, options });
  for (const { messages } of [requests[1], saved, requests[2]]) {
    const call = messages.find(m => m.role === 'assistant').content.find(p => p.type === 'toolCall');
    assert.deepEqual(call.arguments, args);
    const result = messages.find(m => m.role === 'toolResult' && m.toolCallId === call.id);
    assert.deepEqual(result.content, [{ type: 'text', text }]);
  }
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /tab-pilot-host-|tp-pi-/);
  assert.deepEqual(
    requests.at(-1).tools.map((t) => t.name),
    ['dom_observe'],
  );
});

test('only a matching, accepted partial report ends with a successful tool receipt', async (t) => {
  const { service } = setup(t, async () => ({ name: 'report_partial_result', id: 'pending', args: { answer: '尚待核实' } }));
  const flags = {
    ...options, active: ['report_partial_result'],
    tools: [{
      name: 'report_partial_result', description: '报告进度',
      parameters: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
    }],
  };
  for (const partialCallId of ['pending', 'other', undefined]) {
    const db = service.history;
    const runId = db.startRun(db.createConversation().id, '查一下').id;
    const event = await service.request('pi.next', { runId, options: flags });
    assert.equal(event.id, 'pending');
    await service.request('pi.stop', { runId, partialCallId });
    const messages = db.manager(runId).buildSessionProjection().messages;
    const results = messages.filter(m => m.role === 'toolResult');
    assert.equal(results.length, 1);
    assert.equal(results[0].toolCallId, event.id);
    assert.equal(results[0].isError, partialCallId !== event.id);
    if (partialCallId === event.id) {
      assert.equal(results[0].content[0].text, '执行已暂停');
      assert.equal(messages.filter(m => m.role === 'assistant').length, 1);
    }
    db.updateRun(runId, { status: partialCallId === event.id ? 'paused' : 'stopped' });
  }
});

test('stopping a pending Pi tool never replays it after reopening the session', async (t) => {
  const requests = [];
  const { service, create } = setup(t, async (req) => {
    requests.push(req);
    return requests.length === 1 ? { name: 'dom_observe' } : { text: '之前的动作已停止' };
  });
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '试一次').id;
  const event = await service.request('pi.next', { runId, options });
  assert.equal(event.type, 'tool');
  await service.request('pi.stop', { runId });
  db.updateRun(runId, { status: 'stopped', detail: '用户已停止本轮执行。' });
  await assert.rejects(
    service.request('pi.next', { runId, receipt: { id: event.id, text: 'late' } }),
  );
  const next = create();
  const answer = await next.request('pi.next', {
    runId: next.history.startRun(id, '刚才怎么回事').id,
    options,
  });
  assert.equal(answer.text, '之前的动作已停止');
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /late/);
  assert.match(JSON.stringify(requests[1].messages), /用户已停止/);
  next.shutdown();
});

test('cleanToolText masks labelled secrets before Pi receives the tool result, including review and restart', async (t) => {
  const requests = [];
  const { service, create } = setup(t, async ({ messages }) => {
    requests.push(JSON.stringify(messages));
    return requests.length === 1 ? { name: 'dom_observe', id: 'see' } : { text: '已核对' };
  });
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '查看配置').id;
  const secret = crypto.randomUUID().replaceAll('-', '');
  const page = {
    url: 'https://catalog.invalid/current',
    text: 'SSO鉴权:\n启用\nSSO SECRET:\n' + secret + '\nUAC访问控制:\n未启用',
    links: [['产品', 'https://catalog.invalid/detail?item=1']],
    labels: ['密钥：' + secret, '重复显示 ' + secret],
  };
  const call = await service.request('pi.next', { runId, options: { ...options, review: true } });
  const result = await service.request('pi.next', {
    runId, active: options.active, receipt: {
      id: call.id,
      text: JSON.stringify({ page, data: { clientSecret: secret } }),
    },
  });
  assert.equal(requests.length, 3);
  db.finishWithReply(runId, result.text, { status: 'completed' });
  const file = path.join(db.dir, id + '.jsonl');
  const disk = readFileSync(file, 'utf8');
  assert.ok(!disk.includes(secret));
  const restored = create();
  t.after(() => restored.shutdown());
  const next = restored.history.startRun(id, '上次结果呢').id;
  await restored.request('pi.next', { runId: next, options });
  assert.equal(requests.length, 4);
  for (const req of requests.slice(1)) {
    assert.ok(!req.includes(secret));
    const messages = JSON.parse(req);
    const receipt = JSON.parse(messages.find(m => m.role === 'toolResult').content[0].text);
    const observed = receipt.page;
    assert.deepEqual(observed, {
      ...page, text: page.text.replace(secret, '[已隐藏]'),
      labels: ['密钥：[已隐藏]', '重复显示 [已隐藏]'],
    });
  }
});

test('opening legacy evidence preserves original messages, links and interrupted lines without rewriting the file', async t => {
  const { service, create } = setup(t, async () => ({ text: '完成' }));
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '查看配置').id;
  const url = 'https://catalog.invalid/detail?item=1';
  const historicalPage = { url, links: [['产品', url]], text: 'SSO SECRET:\n[已隐藏]\nSSO鉴权: 启用' };
  const manager = db.manager(runId);
  manager.appendMessage({
    role: 'toolResult', toolName: 'dom_observe', toolCallId: 'previous-call', isError: false,
    content: [{ type: 'text', text: JSON.stringify({ historicalPage }) }], timestamp: Date.now(),
    details: { runId },
  });
  db.appendMessage(id, { role: 'tool', runId, text: '候选列表', data: { label: '密码：[已隐藏]' } });
  db.finishWithReply(runId, '已核对', { status: 'completed' });
  service.shutdown();
  const file = path.join(db.dir, id + '.jsonl');
  const fixture = readFileSync(file, 'utf8') + '{"truncated"\n';
  const secret = crypto.randomUUID().replaceAll('-', '');
  const old = fixture.replaceAll('[已隐藏]', secret);
  assert.notEqual(old, fixture);
  writeFileSync(file, old);
  for (let i = 0; i < 2; i++) {
    const next = create();
    const messages = next.history.listMessages(id);
    assert.equal(messages.find(m => m.role === 'tool').data.label, '密码：' + secret);
    assert.deepEqual(next.history.observation(runId, 'previous-call'), {
      ...historicalPage, text: historicalPage.text.replace('[已隐藏]', secret),
    });
    const projection = next.history.manager(runId).buildSessionProjection();
    assert.ok(JSON.stringify(projection.messages).includes(secret));
    assert.equal(readFileSync(file, 'utf8'), old);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    next.shutdown();
  }
});

test('a late or concurrent receipt cannot cancel the pending Pi request', async t => {
  const { service } = setup(t, async ({ messages }) =>
    messages.some(m => m.role === 'toolResult') ? { text: '收到' } : { name: 'dom_observe', id: 'current' },
  );
  const db = service.history;
  const runId = db.startRun(db.createConversation().id, '查看').id;
  const call = await service.request('pi.next', { runId, options });
  const submit = id => service.request('pi.next', {
    runId, active: options.active, receipt: { id, text: '已观察' },
  });
  await assert.rejects(submit('old'), { code: 'INVALID_RECEIPT' });
  const [answer] = await Promise.all([
    submit(call.id),
    assert.rejects(submit(call.id), { code: 'SESSION_BUSY' }),
  ]);
  assert.equal(answer.text, '收到');
  const messages = db.manager(runId).buildSessionProjection().messages;
  assert.deepEqual(messages.filter(m => m.role === 'toolResult').map(m => m.toolCallId), [call.id]);
});

test('timeout while Chrome holds a tool returns a pause instead of replaying the old call', async t => {
  const { service } = setup(t, async () => ({ name: 'dom_observe', id: 'expires' }));
  const db = service.history;
  const runId = db.startRun(db.createConversation().id, '查看').id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = await service.request('pi.next', { runId, options });
  assert.equal(call.type, 'tool');
  t.mock.timers.tick(300_000);
  const next = await service.request('pi.next', {
    runId, active: options.active, receipt: { id: call.id, text: '迟到的确认' },
  });
  assert.equal(next.type, 'paused');
  assert.match(next.detail, /5 分钟/);
  const results = db.manager(runId).buildSessionProjection().messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => [m.toolCallId, m.isError]), [[call.id, true]]);
});
