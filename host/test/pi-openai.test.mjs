import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';

const model = 'custom-model-alias';
const servedModel = 'custom-model-2026-11-19';
const tool = {
  type: 'function',
  name: 'lookup',
  description: 'Look up an order',
  strict: true,
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
};
const input = [{ role: 'user', content: 'Look up order 42' }];
const turnParams = { instructions: 'Use the observed order status.', input, tools: [tool] };
let directory, turn, summarize, publicError;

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
  ({ turn, summarize, publicError } = await import('../dist/model.js'));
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

test('a stateless Responses tool round trip preserves signatures, tool ids, usage and credential selection', async (t) => {
  const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque-fixture', summary: [] };
  const call = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_42',
    name: 'lookup',
    arguments: '{"id":"42"}',
    status: 'completed',
  };
  const requests = mockResponses(t, events([reasoning, call]), events([answer('Delivered')]));
  const first = await turn({ ...turnParams, requireTool: true });
  assert.equal(first.responseId, 'resp_fixture');
  assert.equal(first.model, servedModel);
  assert.equal(first.usage.input_tokens, 20);
  assert.equal(first.usage.output_tokens, 4);

  const [request] = requests;
  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(request.body.model, model);
  assert.equal(request.headers.get('authorization'), 'Bearer sk-platform-fixture');
  assert.equal(request.headers.get('openai-organization'), null);
  assert.equal(request.headers.get('openai-project'), null);
  assert.equal(request.body.stream, true);
  assert.equal(request.body.store, false);
  assert.equal(request.body.max_output_tokens, 4096);
  assert.equal(request.body.parallel_tool_calls, false);
  assert.equal(request.body.tool_choice, 'required');
  assert.ok(request.body.include.includes('reasoning.encrypted_content'));
  assert.deepEqual(request.body.tools, [tool]);
  assert.equal(first.output.find((item) => item.type === 'function_call')?.call_id, 'call_42');

  const observed = { type: 'function_call_output', call_id: 'call_42', output: 'Delivered' };
  const second = await turn({ ...turnParams, input: [...input, ...first.output, observed] });
  assert.equal(second.output.find((item) => item.type === 'message')?.content[0].text, 'Delivered');
  assert.notEqual(requests[1].body.tool_choice, 'required');
  const replay = requests[1].body.input;
  assert.deepEqual(
    replay.find((item) => item.type === 'reasoning'),
    reasoning,
  );
  const replayCall = replay.find((item) => item.type === 'function_call');
  assert.equal(replayCall.id, call.id);
  assert.equal(replayCall.call_id, call.call_id);
  assert.equal(replayCall.arguments, call.arguments);
  const replayResult = replay.find((item) => item.type === 'function_call_output');
  assert.equal(replayResult.call_id, call.call_id);
  assert.match(JSON.stringify(replayResult.output), /Delivered/);
});

test('cloud summaries use strict structured output and reject invented source references', async (t) => {
  const entries = [{ text: 'Save the receipt', sourceIds: ['m1'] }];
  const messages = [{ role: 'user', id: 'm1', text: 'Save the receipt' }];
  const requests = mockResponses(
    t,
    events([answer(JSON.stringify({ entries }))]),
    events([answer(JSON.stringify({ entries: [{ ...entries[0], sourceIds: ['missing'] }] }))]),
  );
  assert.deepEqual(await summarize({ messages }), { entries });
  const format = requests[0].body.text.format;
  assert.equal(format.type, 'json_schema');
  assert.equal(format.strict, true);
  assert.deepEqual(format.schema.properties.entries.items.required, ['text', 'sourceIds']);
  assert.equal(requests[0].body.max_output_tokens, 2500);
  await assert.rejects(summarize({ messages }), { code: 'SUMMARY_INVALID' });
});

test('incomplete output and HTTP errors produce safe public failures', async (t) => {
  const privateDetail = 'provider body with sk-secret-fixture';
  const errorBody = { error: { message: privateDetail, type: 'invalid_request_error' } };
  const requests = mockResponses(
    t,
    events([answer('partial')], 'incomplete'),
    events([], 'failed'),
    Response.json(errorBody, { status: 401 }),
    Response.json(errorBody, { status: 429 }),
  );
  for (const code of ['MODEL_INCOMPLETE', 'MODEL_INCOMPLETE', 'MODEL_AUTH', 'MODEL_LIMIT']) {
    await assert.rejects(turn(turnParams), (error) => {
      const failure = publicError(error);
      assert.equal(failure.code, code);
      assert.doesNotMatch(JSON.stringify(failure), /sk-secret-fixture|provider body/);
      return true;
    });
  }
  assert.equal(requests.length, 4);
});

test('cancelling a cloud turn aborts its in-flight fetch', { timeout: 5_000 }, async (t) => {
  const controller = new AbortController();
  let transportAborted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new Request(url, options);
    return new Promise((_, reject) => {
      request.signal.addEventListener(
        'abort',
        () => {
          transportAborted = true;
          reject(request.signal.reason);
        },
        { once: true },
      );
      controller.abort();
    });
  });
  await assert.rejects(turn(turnParams, controller.signal));
  assert.equal(transportAborted, true);
});

test('Responses retains a stable input prefix across several page and tool exchanges', async t => {
  const toolTurn = n => events([{
    id: 'fc_' + n, type: 'function_call', call_id: 'call_' + n, name: 'lookup',
    arguments: JSON.stringify({ id: String(n) }), status: 'completed',
  }]);
  const requests = mockResponses(t, toolTurn(1), toolTurn(2), events([answer('OK')]));
  const messages = [...input];
  for (const n of [1, 2]) {
    const reply = await turn({ ...turnParams, input: messages });
    messages.push(...reply.output,
      { type: 'function_call_output', call_id: 'call_' + n, output: 'found ' + n },
      { role: 'user', content: 'observation ' + n });
  }
  await turn({ ...turnParams, input: messages });
  const previous = requests[1].body.input;
  const last = requests[2].body.input;
  assert.deepEqual(last.slice(0, previous.length), previous);
  assert.deepEqual(last.filter(i => i.type === 'function_call_output').map(i => i.call_id), ['call_1', 'call_2']);
});
