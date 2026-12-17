import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createModels } from '@earendil-works/pi-ai';
import { localProvider, localPiModel } from '../dist/local-llm.js';

const lookup = {
  name: 'lookup',
  description: '查颜色',
  parameters: {
    type: 'object',
    properties: { color: { type: 'string', enum: ['blue', 'red'] } },
    required: ['color'],
    additionalProperties: false,
  },
};
const user = { role: 'user', content: '查红色', timestamp: 1 };
const call = (name, args) => JSON.stringify({ kind: 'tool', name, arguments: args });
const answer = JSON.stringify({ kind: 'answer', text: '已完成' });

async function fixture(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    handler(req, res, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  // Exercise the production HTTP client on an ephemeral port without contacting the user's LocalLLM.
  const request = http.request;
  t.mock.method(http, 'request', (endpoint, options, cb) => {
    assert.equal(endpoint, 'http://127.0.0.1:18765/v1/chat/completions');
    assert.equal(options.agent, false);
    const target = new URL(endpoint);
    target.port = String(server.address().port);
    return request(target, options, cb);
  });
  const models = createModels();
  models.setProvider(localProvider);
  return (context, options) =>
    models.complete(localPiModel, context, { apiKey: 'test-token', ...options });
}

function reply(res, text, finishReason = 'stop') {
  res.end(
    JSON.stringify({
      id: 'test-id',
      model: 'codex-local',
      choices: [{ message: { role: 'assistant', content: text }, finish_reason: finishReason }],
    }),
  );
}

test('pi completes a LocalLLM tool turn, replays its ID, evidence and screenshot, then gets an answer', async (t) => {
  const payloads = [];
  const complete = await fixture(t, (req, res, body) => {
    assert.equal(req.headers.authorization, 'Bearer test-token');
    payloads.push(body);
    reply(res, payloads.length === 1 ? call('lookup', { color: 'red' }) : answer);
  });
  const context = { systemPrompt: '解答问题', tools: [lookup], messages: [user] };
  const first = await complete(context);
  assert.equal(first.stopReason, 'toolUse');
  assert.equal(first.responseId, 'test-id');
  assert.equal(first.responseModel, 'codex-local');
  const [tool] = first.content;
  assert.equal(tool.name, 'lookup');
  assert.ok(tool.id);
  assert.deepEqual(tool.arguments, { color: 'red' });
  const data = 'ZXhhbXBsZQ==';
  const second = await complete({
    ...context,
    messages: [
      ...context.messages,
      first,
      {
        role: 'toolResult',
        toolCallId: tool.id,
        toolName: tool.name,
        isError: false,
        timestamp: 2,
        content: [{ type: 'text', text: '红色圆圈' }],
      },
      { role: 'user', timestamp: 3, content: [{ type: 'image', mimeType: 'image/png', data }] },
    ],
  });
  assert.equal(second.stopReason, 'stop');
  assert.deepEqual(second.content, [{ type: 'text', text: '已完成' }]);
  assert.deepEqual(Object.keys(payloads[0]).sort(), ['messages', 'model']);
  assert.equal(payloads[0].model, 'codex-local');
  assert.match(payloads[0].messages[0].content, /Registered tools/);
  assert.ok(payloads[0].messages[0].content.includes(lookup.description));
  const messages = payloads[1].messages;
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'user', 'user'],
  );
  assert.equal(JSON.parse(messages[2].content).call_id, tool.id);
  assert.deepEqual(JSON.parse(messages[3].content), {
    kind: 'tool_result',
    call_id: tool.id,
    output: '红色圆圈',
  });
  assert.deepEqual(messages[4].content, [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } },
  ]);
});

test('LocalLLM rejects malformed decisions before handing calls to Pi', async (t) => {
  let text;
  const complete = await fixture(t, (_req, res) => reply(res, text));
  for (const invalid of [
    call('other', {}),
    call('lookup', []),
    call('lookup', null),
    'plain text',
  ]) {
    text = invalid;
    const result = await complete({ tools: [lookup], messages: [user] });
    assert.equal(result.stopReason, 'error');
    assert.equal(result.rawStopReason, 'MODEL_DECISION');
  }
});

test('requests without tools return plain text for Pi compaction and review', async t => {
  const complete = await fixture(t, (_req, res, body) => {
    assert.deepEqual(body.messages[0], { role: 'system', content: '压缩历史' });
    reply(res, '已核实');
  });
  const result = await complete({ systemPrompt: '压缩历史', messages: [user] });
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(result.content, [{ type: 'text', text: '已核实' }]);
});

test('LocalLLM redirections and incomplete completions fail without disclosing their bodies', async (t) => {
  let hits = 0;
  const complete = await fixture(t, (_req, res) => {
    if (++hits === 1) {
      res.writeHead(307, { location: 'http://example.invalid/test' });
      res.end('test-sensitive-content');
    } else reply(res, 'test-sensitive-content', 'length');
  });
  const context = { messages: [user] };
  const redirect = await complete(context);
  assert.equal(redirect.stopReason, 'error');
  assert.equal(redirect.rawStopReason, 'LOCAL_LLM_REQUEST');
  assert.match(redirect.errorMessage, /307/);
  const incomplete = await complete(context);
  assert.equal(incomplete.rawStopReason, 'MODEL_INCOMPLETE');
  for (const result of [redirect, incomplete]) {
    assert.doesNotMatch(result.errorMessage, /test-sensitive-content|test-token/);
  }
  assert.equal(hits, 2);
});

test('stopping a LocalLLM call closes the in-flight loopback request', async (t) => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const complete = await fixture(t, (_req, res) => {
    res.on('close', closed.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const result = complete({ messages: [user] }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.equal((await result).stopReason, 'aborted');
  await closed.promise;
});

test('Pi AgentSession uses the LocalLLM adapter for browser actions and subsequent replies', async t => {
  const { PiService } = await import('../dist/pi-session.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(),'tp-local-session-'));
  const requests = [];
  await fixture(t,(req,res,body)=>{
    requests.push(body);
    assert.equal(req.headers.authorization,'Bearer test-token');
    reply(res,requests.length === 1 ? call('dom_observe',{}) : answer);
  });
  const service = new PiService(root,crypto.randomUUID(),async()=>({ model:localPiModel,key:'test-token' }));
  t.after(()=>{service.shutdown();return rm(root,{recursive:true,force:true});});
  const runId = service.history.startRun(service.history.createConversation().id,'查看').id;
  const tool = { name:'dom_observe',description:'读取',parameters:{type:'object',properties:{},required:[],additionalProperties:false} };
  const active = [tool.name];
  const event = await service.request('pi.next',{runId,options:{tools:[tool],instructions:'请核对',active}});
  assert.equal(event.name,'dom_observe');
  const final = await service.request('pi.next',{runId,active,receipt:{id:event.id,text:JSON.stringify({summary:'SSO'})}});
  assert.equal(final.text,'已完成');
  assert.equal(requests.length,2);
  assert.match(JSON.stringify(requests[1].messages),/SSO/);
});
