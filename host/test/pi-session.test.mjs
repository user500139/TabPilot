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

test('real Pi SDK tool loop, isolated capabilities, durable history and restart follow-up', async (t) => {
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
  const answer = await service.request('pi.next', {
    runId,
    active: ['dom_observe', 'dom_click'],
    receipt: {
      id: next.id,
      text: 'SSO 配置 live-ref',
      history: 'SSO 配置',
      image: 'data:image/png;base64,aGVsbG8=',
    },
  });
  assert.equal(answer.text, '已核对');
  assert.match(JSON.stringify(requests[1].messages), /live-ref/);
  assert.ok(requests[1].tools.some((t) => t.name === 'dom_click'));
  db.finishWithReply(runId, answer.text, { status: 'completed' });
  service.shutdown();
  const file = path.join(root, 'sessions', profile, id + '.jsonl');
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /live-ref|aGVsbG8=|test-private-key/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const entries = SessionManager.open(file).getEntries();
  assert.ok(entries.some((e) => e.type === 'message' && e.message.role === 'toolResult'));
  const other = create();
  assert.equal((await other.history.listConversations())[0].id, id);
  const nextId = other.history.startRun(id, '都只有sso配置吗？').id;
  const reply = await other.request('pi.next', { runId: nextId, options });
  assert.equal(reply.text, '只有 SSO 配置');
  assert.equal(requests.length, 3);
  const history = JSON.stringify(requests[2].messages);
  assert.match(history, /SSO 配置/);
  assert.match(history, /已核对/);
  assert.doesNotMatch(history, /live-ref|aGVsbG8=/);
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
  assert.ok(requests[1].messages.some((m) => m.role === 'toolResult' && m.isError));
  assert.equal(db.listActions(runId).length, 0);
});

test('resuming the same live manager drops images and form arguments while keeping the previous result', async (t) => {
  const requests = [];
  const { service } = setup(t, async (req) => {
    requests.push(req);
    if (requests.length === 1)
      return { name: 'dom_fill', args: { value: 'secret-draft', ref: 'r-deadbeef' } };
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
  assert.equal(next.args.value, 'secret-draft');
  const reply = await service.request('pi.next', {
    runId,
    active: flags.active,
    receipt: {
      id: next.id,
      text: 'secret-draft',
      history: '完成填写',
      image: 'data:image/png;base64,aGVsbG8=',
    },
  });
  db.finishWithReply(runId, reply.text, { status: 'completed' });
  assert.doesNotMatch(
    readFileSync(path.join(db.dir, id + '.jsonl'), 'utf8'),
    /secret-draft|r-deadbeef|aGVsbG8=/,
  );
  await service.request('pi.next', { runId: db.startRun(id, '上次呢').id, options });
  const input = JSON.stringify(requests.at(-1).messages);
  assert.doesNotMatch(input, /secret-draft|r-deadbeef|aGVsbG8=|tab-pilot-host-|tp-pi-/);
  assert.match(input, /完成填写/);
  assert.deepEqual(
    requests.at(-1).tools.map((t) => t.name),
    ['dom_observe'],
  );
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
    service.request('pi.next', { runId, receipt: { id: event.id, text: 'late', history: 'late' } }),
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

test('mask decoded browser receipts before live requests, review, storage and restart', async (t) => {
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
      history: JSON.stringify({ historicalPage: page }),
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
    const observed = receipt.page ?? receipt.historicalPage;
    assert.deepEqual(observed, {
      ...page, text: page.text.replace(secret, '[已隐藏]'),
      labels: ['密钥：[已隐藏]', '重复显示 [已隐藏]'],
    });
  }
});

test('opening legacy evidence masks only affected data and preserves IDs, links and interrupted lines', async t => {
  const { service, create } = setup(t, async () => ({ text: '完成' }));
  const db = service.history;
  const { id } = db.createConversation();
  const runId = db.startRun(id, '查看配置').id;
  const url = 'https://catalog.invalid/detail?item=1';
  const historicalPage = { url, links: [['产品', url]], text: 'SSO SECRET:\n[已隐藏]\nSSO鉴权: 启用' };
  const manager = db.manager(runId);
  manager.appendMessage({
    role: 'toolResult', toolName: 'dom_observe', toolCallId: 'previous-call', isError: false,
    content: [{ type: 'text', text: 'live' }], timestamp: Date.now(),
    details: { history: JSON.stringify({ historicalPage }), runId },
  });
  db.appendMessage(id, { role: 'tool', runId, text: '候选列表', data: { label: '密码：[已隐藏]' } });
  db.finishWithReply(runId, '已核对', { status: 'completed' });
  service.shutdown();
  const file = path.join(db.dir, id + '.jsonl');
  const expected = readFileSync(file, 'utf8') + '{"truncated"\n';
  const secret = crypto.randomUUID().replaceAll('-', '');
  const old = expected.replaceAll('[已隐藏]', secret);
  assert.notEqual(old, expected);
  writeFileSync(file, old);
  for (let i = 0; i < 2; i++) {
    const next = create();
    next.history.listMessages(id);
    assert.deepEqual(next.history.observation(runId, 'previous-call'), historicalPage);
    assert.ok(!JSON.stringify(next.history.manager(runId).buildSessionProjection()).includes(secret));
    assert.equal(readFileSync(file, 'utf8'), expected);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    next.shutdown();
  }
});
