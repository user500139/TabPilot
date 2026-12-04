import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDecision, chatMessages } from '../dist/local-llm.js';

const tools = [
  {
    type: 'function',
    name: 'lookup',
    parameters: {
      type: 'object',
      properties: { color: { type: 'string', enum: ['blue', 'red'] } },
      required: ['color'],
      additionalProperties: false,
    },
  },
];
const call = (name, args) => JSON.stringify({ kind: 'tool', name, arguments: args });
const answer = JSON.stringify({ kind: 'answer', text: '已完成' });

test('local tool decisions accept only a registered tool with matching arguments', () => {
  const decision = localDecision(call('lookup', { color: 'blue' }), tools, true);
  assert.equal(decision.name, 'lookup');
  assert.ok(decision.call_id);
  assert.deepEqual(JSON.parse(decision.arguments), { color: 'blue' });
  for (const invalid of [
    call('other', {}),
    call('lookup', {}),
    call('lookup', { color: 'green' }),
    call('lookup', { color: 'red', unlisted: true }),
    answer,
    'plain text',
  ]) {
    assert.throws(() => localDecision(invalid, tools, true), { code: 'MODEL_DECISION' });
  }
  assert.equal(localDecision(answer, tools, false).content[0].text, '已完成');
});

test('chat messages preserve call IDs and images when replaying observations', () => {
  const url = 'data:image/png;base64,example';
  const toolCall = localDecision(call('lookup', { color: 'red' }), tools, true);
  const messages = chatMessages([
    { role: 'user', content: '查红色' },
    { type: 'reasoning' },
    toolCall,
    { type: 'function_call_output', call_id: toolCall.call_id, output: '红色圆圈' },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: url, detail: 'high' }] },
  ]);
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'user'],
  );
  const invocation = JSON.parse(messages[1].content),
    result = JSON.parse(messages[2].content);
  assert.equal(invocation.call_id, result.call_id);
  assert.deepEqual(result, { kind: 'tool_result', call_id: toolCall.call_id, output: '红色圆圈' });
  assert.deepEqual(messages[3].content, [{ type: 'image_url', image_url: { url } }]);
});
