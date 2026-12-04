import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { publicError, turn } from './model.js';
import { HostError } from './validation.js';

const orderId = 'ORDER-123';
const lookup = {
  type: 'function',
  name: 'lookup_order',
  description: 'Read the current order status and receipt from the order file.',
  strict: true,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
  },
};
const instructions =
  "Answer the user's order query. Always use lookup_order once for current data. Report the exact status and receipt if found. If missing, report NOT_FOUND.";

async function verifyCase(
  file: string,
  requested: string,
  expected: { status: string; receipt: string } | null,
) {
  const input: unknown[] = [
    { role: 'user', content: 'What is the status and receipt of ' + requested + '?' },
  ];
  const first = await turn({ instructions, input, tools: [lookup] });
  const calls = first.output.filter((item) => item.type === 'function_call');
  if (
    calls.length !== 1 ||
    calls[0].name !== 'lookup_order' ||
    JSON.parse(calls[0].arguments).orderId !== requested
  )
    throw new HostError('CLI_FAILURE', '模型未按预期调用订单查询工具。');
  const data = JSON.parse(await readFile(file, 'utf8'));
  const output = data[requested] || { status: 'NOT_FOUND' };
  input.push(...first.output, {
    type: 'function_call_output',
    call_id: calls[0].call_id,
    output: JSON.stringify(output),
  });
  const second = await turn({ instructions, input, tools: [lookup] });
  const answer = second.output
    .flatMap((item) =>
      item.type === 'message'
        ? item.content.flatMap((part) => (part.type === 'output_text' ? [part.text] : []))
        : [],
    )
    .join('');
  if (
    expected
      ? !answer.includes(expected.status) || !answer.includes(expected.receipt)
      : !answer.includes('NOT_FOUND')
  ) {
    throw new HostError('CLI_FAILURE', '最终回复与当次订单文件不匹配。');
  }
  console.log(
    JSON.stringify({ model: first.model, orderId: requested, callId: calls[0].call_id, verified: true }),
  );
}

async function main() {
  const directory = await mkdtemp(path.join(tmpdir(), 'tab-pilot-order-'));
  try {
    const file = path.join(directory, 'orders.json');
    for (const status of ['NEW', 'COMPLETE']) {
      const order = { status, receipt: randomUUID() };
      await writeFile(file, JSON.stringify({ [orderId]: order }));
      await verifyCase(file, orderId, order);
    }
    await verifyCase(file, 'MISSING-456', null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(JSON.stringify(publicError(error)));
  process.exitCode = 1;
});
