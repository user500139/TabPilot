import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareResponsesPrompt } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { restoreImageDetail, turnContext, turnResult } from '../dist/model-wire.js';

const model = { id: 'test', api: 'openai-responses', provider: 'openai', input: ['text', 'image'] };
const tool = {
  type: 'function',
  name: 'search',
  description: 'Look up a result',
  strict: true,
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
};
const usage = {
  input: 12,
  output: 9,
  cacheRead: 7,
  cacheWrite: 3,
  totalTokens: 31,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const response = (content) => ({
  role: 'assistant',
  api: model.api,
  provider: model.provider,
  model: model.id,
  responseId: 'resp_1',
  responseModel: 'test-snapshot',
  content,
  usage,
  timestamp: 0,
  stopReason: 'toolUse',
});
const call = { type: 'toolCall', id: 'call_a|fc_b', name: 'search', arguments: { query: 'blue' } };
const thinking = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' };

test('a pi reply round trips through Native Messaging and the Responses provider', () => {
  const result = turnResult(
    response([{ type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(thinking) }, call]),
  );
  assert.equal(result.model, 'test-snapshot');
  assert.equal(result.responseId, 'resp_1');
  assert.deepEqual(result.usage, { input_tokens: 22, output_tokens: 9 });
  assert.deepEqual(result.output, [
    thinking,
    {
      type: 'function_call',
      call_id: 'call_a',
      id: 'fc_b',
      name: 'search',
      arguments: '{"query":"blue"}',
      status: 'completed',
    },
  ]);

  const screenshot = { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'high' };
  const observation = { type: 'function_call_output', call_id: 'call_a', output: 'blue circle' };
  const input = [
    { role: 'user', content: 'Find blue' },
    ...result.output,
    observation,
    { role: 'user', content: [screenshot] },
  ];
  const context = turnContext(model, 'Look at the page', input, [tool]);
  assert.deepEqual(
    context.messages.map((message) => message.role),
    ['user', 'assistant', 'toolResult', 'user'],
  );
  assert.equal(context.messages[1].content[1].id, context.messages[2].toolCallId);
  const payload = prepareResponsesPrompt(model, normalizeContext(context), new Set(['openai']));
  restoreImageDetail(payload, input);
  assert.deepEqual(payload.input.slice(2), [
    thinking,
    result.output[1],
    observation,
    { role: 'user', content: [screenshot] },
  ]);
  assert.equal(payload.requestTools[0].strict, true);
});

test('assistant text retains its identity and phase, and invalid tool decisions cannot dispatch', () => {
  const textBlock = {
    type: 'text',
    text: 'blue',
    textSignature: '{"v":1,"id":"msg_1","phase":"final_answer"}',
  };
  const reply = turnResult(response([textBlock]));
  assert.equal(reply.output[0].phase, 'final_answer');
  assert.deepEqual(
    turnContext(model, 'instruction', reply.output, []).messages[0].content[0],
    textBlock,
  );
  for (const blocks of [[call, call], [{ ...call, argumentsError: 'invalid JSON' }]]) {
    assert.throws(() => turnResult(response(blocks)), { code: 'MODEL_DECISION' });
  }
  assert.throws(() => turnResult(response([{ type: 'text', text: '  ' }])), {
    code: 'MODEL_INCOMPLETE',
  });
  assert.throws(
    () =>
      turnContext(
        model,
        'look',
        [{ type: 'function_call_output', call_id: 'unknown', output: 'value' }],
        [],
      ),
    { code: 'INVALID_PARAMS' },
  );
});
