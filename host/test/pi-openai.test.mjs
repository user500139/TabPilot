import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';
import { tokenCount } from '../dist/tool-result.js';

const model = 'custom-model-alias';
const servedModel = 'custom-model-2026-11-19';
let directory, PiService;

before(async () => {
  // This file has its own Node test process. Redirect credential lookups to fixtures.
  directory = await mkdtemp(path.join(os.tmpdir(), 'tabpilot-pi-'));
  mock.method(os, 'homedir', () => directory);
  syncBuiltinESMExports();
  const keys = path.join(directory, 'Library', 'Application Support', 'LocalLLM');
  await mkdir(keys, { recursive: true });
  await writeFile(path.join(keys, 'openai-api-key'), 'sk-platform-fixture', { mode: 0o600 });
  await writeFile(
    path.join(directory, 'settings.json'),
    JSON.stringify({ model, keySource: 'local-llm-platform' }),
  );
  Object.assign(process.env, {
    TAB_PILOT_CONFIG_DIR: directory,
    OPENAI_API_KEY: 'sk-other-account-fixture',
    OPENAI_ORG_ID: 'org-other-fixture',
    OPENAI_PROJECT_ID: 'proj-other-fixture',
    OPENAI_BASE_URL: 'https://other-account.invalid/v1',
  });
  ({ PiService } = await import('../dist/pi-session.js'));
});
after(() => rm(directory, { recursive: true, force: true }));

function events(output, status = 'completed') {
  const response = {
    id: 'resp_fixture',
    model: servedModel,
    output,
    status,
    usage: {
      input_tokens: 20,
      input_tokens_details: { cached_tokens: 8 },
      output_tokens: 4,
      total_tokens: 24,
    },
    ...(status === 'incomplete' && { incomplete_details: { reason: 'max_output_tokens' } }),
  };
  const records = [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', item, output_index })),
    { type: 'response.' + status, response },
  ];
  return new Response(records.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function answer(text) {
  return {
    id: 'msg_answer',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function mockResponses(t, ...responses) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new Request(url, options);
    requests.push({ url: request.url, headers: request.headers, body: await request.json() });
    assert.ok(responses.length, 'unexpected extra request');
    return responses.shift();
  });
  return requests;
}

function start(t, tools = []) {
  const service = new PiService(directory, crypto.randomUUID());
  t.after(() => service.shutdown());
  const id = service.history.createConversation().id;
  const runId = service.history.startRun(id, '核实状态').id;
  const active = tools.map(tool => tool.name);
  const result = service.request('pi.next', { runId, options: { instructions: '按需查看', tools, active } });
  return { service, runId, result, active };
}

test('account errors do not expose provider credentials to Chrome or Pi', async t => {
  const body = { error: {message:'provider body with sk-secret-fixture',type:'invalid_request_error'} };
  const requests = mockResponses(t, Response.json(body,{status:401}), Response.json(body,{status:429}));
  for (let i = 0; i < 2; i++) {
    const { service, runId, result } = start(t);
    await assert.rejects(result, error => {
      assert.doesNotMatch(error.message,/sk-secret-fixture|provider body/);
      return true;
    });
    const manager = service.history.manager(runId);
    assert.doesNotMatch(await readFile(manager.getSessionFile(),'utf8'),/sk-secret-fixture|provider body/);
  }
  assert.equal(requests.length, 2);
});

test('stopping a Pi prompt aborts the in-flight Responses fetch', {timeout:5000}, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new Request(url, options);
    started.resolve();
    return new Promise((_, reject) => request.signal.addEventListener('abort', () => {
      closed.resolve();
      reject(request.signal.reason);
    }, {once:true}));
  });
  const {service,runId,result} = start(t);
  await started.promise;
  await service.request('pi.stop',{runId});
  await closed.promise;
  assert.equal((await result).type,'paused');
});

test('Pi keeps the request prefix and paired receipts across tool calls', async t => {
  const toolTurn = n => events([{
    id:'fc_'+n, type:'function_call', call_id:'call_'+n, name:'dom_observe', arguments:'{}', status:'completed',
  }]);
  const requests = mockResponses(t, toolTurn(1), toolTurn(2), events([answer('OK')]));
  const {service,runId,result,active} = start(t,[{name:'dom_observe',description:'读取',
    parameters:{type:'object',properties:{},required:[],additionalProperties:false}}]);
  let event = await result;
  for (const n of [1,2]) {
    assert.equal(event.name,'dom_observe');
    event = await service.request('pi.next',{runId,active,receipt:{id:event.id,text:JSON.stringify({summary:'observed '+n})}});
  }
  assert.equal(event.text,'OK');
  for (const { body } of requests) {
    assert.deepEqual(body.tools.map(t => [t.name, t.strict]), [['dom_observe', true]]);
    assert.equal(body.parallel_tool_calls, false);
  }
  const previous = requests[1].body.input;
  const last = requests[2].body.input;
  assert.deepEqual(last.slice(0, previous.length), previous);
  assert.deepEqual(last.filter(i => i.type === 'function_call_output').map(i=>i.call_id),['call_1','call_2']);
});

test('Responses rejects raw coercible inputs before Chrome and returns paired errors for correction', async t => {
  const properties = {
    value: { type: 'string' }, x: { type: 'number' },
    externalEffect: { type: 'boolean' }, confirmBeforeAction: { type: 'boolean' },
  };
  const tool = { name: 'dom_fill', description: '填写', parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } };
  const valid = { value: '示例', x: 1, externalEffect: false, confirmBeforeAction: true };
  const invalid = [{ value: null }, { x: '' }, { externalEffect: 1 }, { confirmBeforeAction: null }];
  const requests = mockResponses(t, ...invalid.map((bad, n) => events([{
    id: 'fc_' + n, type: 'function_call', call_id: 'call_' + n, name: tool.name,
    arguments: JSON.stringify({ ...valid, ...bad }), status: 'completed',
  }])), events([answer('请核对参数')]));
  const { service, runId, result } = start(t, [tool]);
  assert.equal((await result).text, '请核对参数');
  assert.deepEqual(service.history.listActions(runId), []);
  const body = requests.at(-1).body;
  assert.equal(body.tools[0].strict, true);
  const rejected = body.input.filter(item => item.type === 'function_call_output');
  assert.equal(rejected.length, invalid.length);
  for (const [index, item] of rejected.entries()) {
    assert.equal(item.call_id, 'call_' + index);
    assert.match(JSON.stringify(item.output), /未执行/);
    assert.ok(JSON.stringify(item.output).includes(Object.keys(invalid[index])[0]));
  }
});

test('Pi AgentSession uses the selected platform credential and Responses model alias', async t => {
  const requests = mockResponses(t, events([answer('完整回复')]));
  const service = new PiService(directory, crypto.randomUUID());
  t.after(() => service.shutdown());
  const conversation = service.history.createConversation();
  const runId = service.history.startRun(conversation.id, '你好').id;
  const reply = await service.request('pi.next', {runId, options: {
    instructions:'仅对话',tools:[],active:[],
  }});
  assert.equal(reply.text,'完整回复');
  assert.equal(requests.length,1);
  const [request] = requests;
  assert.equal(request.url,'https://api.openai.com/v1/responses');
  assert.equal(request.headers.get('authorization'),'Bearer sk-platform-fixture');
  assert.equal(request.headers.get('openai-organization'),null);
  assert.equal(request.headers.get('openai-project'),null);
  assert.equal(request.body.model, model);
  assert.equal(request.body.store,false);
  assert.deepEqual(request.body.tools ?? [],[]);
});

test('only Pi compaction uses Sol, including both summaries of a split turn', async t => {
  const tool = { name: 'dom_observe', description: '查看',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } };
  const options = { instructions: '按需查看', tools: [tool], active: [tool.name] };
  const requests = mockResponses(t,
    events([{ type: 'function_call', id: 'fc_old', call_id: 'call_old',
      name: tool.name, arguments: '{}', status: 'completed' }]),
    events([answer('已记录')]),
    events([{ type: 'function_call', id: 'fc_read', call_id: 'call_read',
      name: tool.name, arguments: '{}', status: 'completed' }]),
    events([answer('历史摘要')]),
    events([answer('本轮摘要')]),
    events([answer('查看完成')]),
    events([answer('复核完成')]),
  );
  const service = new PiService(directory, crypto.randomUUID());
  t.after(() => service.shutdown());
  const db = service.history;
  const { id } = db.createConversation();
  const first = db.startRun(id, '记下我选的是蓝色').id;
  const observation = await service.request('pi.next', { runId: first, options });
  const evidence = ' blue'.repeat(2001) + ' 尾部证据 $&';
  const reply = await service.request('pi.next', {
    runId: first, active: options.active, receipt: { id: observation.id, text: evidence },
  });
  db.finishWithReply(first, reply.text, { status: 'completed' });
  const runId = db.startRun(id, '查看页面').id;
  const call = await service.request('pi.next', { runId, options: { ...options, review: true } });
  assert.equal(call.name, tool.name);
  // Cross the alias's 24k threshold mid-turn, leaving the tool pair in the retained tail.
  const result = await service.request('pi.next', {
    runId, active: options.active, receipt: {
      id: call.id,
      text: JSON.stringify({ page: {
        controls: [{ ref: 'temp-control', value: 'temp-draft', checked: false }], text: 'x'.repeat(100000) } }),
    },
  });
  assert.equal(result.text, '复核完成');
  assert.deepEqual(requests.map(r => r.body.model), [
    model, model, model, 'gpt-6.1-sol', 'gpt-6.1-sol', model, model,
  ]);
  assert.ok(JSON.stringify(requests[3].body.input).includes(evidence));
  for (const { body, headers } of requests.slice(3, 5)) {
    assert.equal(headers.get('authorization'), 'Bearer sk-platform-fixture');
    assert.equal(body.store, false);
    assert.deepEqual(body.tools ?? [], []);
  }
  // The current tool pair stays in the retained tail. Pi summarizes only
  // earlier messages and the user request that preceded the tool call.
  const prefix = JSON.stringify(requests[4].body.input);
  assert.match(prefix, /查看页面/);
  assert.doesNotMatch(prefix, /dom_observe|Tool result/);
  assert.match(JSON.stringify(requests[5].body.input), /历史摘要.*本轮摘要/);
  for (const { body } of requests.slice(5)) {
    const receipt = body.input.find(i => i.type === 'function_call_output');
    assert.equal(receipt.call_id, 'call_read');
    assert.ok(tokenCount(receipt.output) <= 10000);
    assert.equal(JSON.parse(receipt.output).resultTruncated, true);
    assert.match(JSON.stringify(receipt), /temp-control/);
    assert.match(JSON.stringify(receipt), /temp-draft/);
  }
});

test('Pi AgentSession forwards real Responses tool results and supports subsequent turns', async t => {
  const call = {type:'function_call',id:'fc_read',call_id:'call_read',name:'dom_observe',arguments:'{}',status:'completed'};
  const requests = mockResponses(t,events([call]),events([answer('看到了')]),events([answer('配置项')]));
  const service = new PiService(directory,crypto.randomUUID());
  t.after(()=>service.shutdown());
  const db = service.history;
  const {id} = db.createConversation();
  const runId = db.startRun(id,'查看').id;
  const options = {instructions:'按需查看',active:['dom_observe'],tools:[
    {name:'dom_observe',description:'查看',parameters:{type:'object',properties:{},required:[],additionalProperties:false}},
  ]};
  const event = await service.request('pi.next',{runId,options});
  assert.equal(event.name,'dom_observe');
  const result = await service.request('pi.next',{runId,active:options.active,receipt:{
    id:event.id,text:JSON.stringify({page:{text:'SSO 配置',controls:[{ref:'live-control',checked:true}]}})
  }});
  assert.equal(result.text,'看到了');
  db.finishWithReply(runId,result.text,{status:'completed'});
  const follow = await service.request('pi.next',{runId:db.startRun(id,'刚才看到什么').id,options});
  assert.equal(follow.text,'配置项');
  assert.equal(requests.length,3);
  for (const {body} of requests.slice(1)) {
    assert.equal(body.input.find(i=>i.type==='function_call').call_id,'call_read');
    const item = body.input.find(i=>i.type==='function_call_output');
    assert.equal(item.call_id,'call_read');
    assert.match(JSON.stringify(item),/SSO 配置/);
    assert.deepEqual(body.tools.map(t=>t.name),['dom_observe']);
    assert.equal(body.parallel_tool_calls,false);
    assert.equal(body.store,false);
  }
  assert.match(JSON.stringify(requests[1].body.input),/live-control/);
  assert.deepEqual(requests[2].body.input.find(i => i.type === 'function_call_output'),
    requests[1].body.input.find(i => i.type === 'function_call_output'));
});
