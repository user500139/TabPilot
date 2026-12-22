import { expect, it, vi } from 'vitest';
import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { native, respondWith } from './pi-harness';
import { PiTurn } from '../extension/agent/turn';
import { schemas } from '../extension/agent/tool-dispatcher';
import { instructions } from '../extension/agent/protocol';
import { historyStore as db } from '../extension/history';
import { checkArgs } from '../extension/browser/tools';
import { tokenCount } from '../host/src/tool-result';

const transport = vi.hoisted(() => ({ execute: vi.fn(), observe: vi.fn() }));
vi.mock('../extension/browser', async original => ({
  ...await original<typeof import('../extension/browser')>(),
  prepareAction: async () => ({ confirmation: null }),
  observe: transport.observe, executeAction: transport.execute, releaseBrowser: async () => {},
}));

const validators = new Map(schemas.map(t => [t.name, compile(t.parameters, { formats })]));
const ref = 'r-abc000000000000000000001';
const value = '白玉兰';
const task = '将当前网页的备注替换为白玉兰，只填草稿，核实后仅回复“已填写”，不要提交。';
const fill = { ref, value, mode: 'replace', waitForText: [] };
const actions = [{ id: 'observe', name: 'dom_observe', args: {} }, { id: 'fill', name: 'dom_fill', args: fill }];
const final = '已填写';

it('checks every registered schema and rejects the invalid input variants from the audit', () => {
  expect(validators.size).toBe(schemas.length);
  for (const t of schemas) {
    expect(t.strict).toBe(true);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(t.parameters.required).toEqual(Object.keys(t.parameters.properties));
    expect(validators.get(t.name)!.check({ unexpected: true })).toBe(false);
  }
  const scan = { source: 1, scope: 'list', mode: 'current', nextRef: '', scrollTarget: '', keyColumn: 0,
    columns: [], minOccurrences: 0, filterColumn: 0, operator: 'contains', value: '', limit: 1, cursor: '', waitForText: [] };
  for (const [name, valid, invalid] of [
    ['dom_scan', scan, [{ limit: 0 }, { limit: 1.5 }, { waitForText: ['ok'] }]],
    ['dom_find', { query: '备注', role: '', offset: 0 }, [{ offset: -1 }]],
    ['dom_wait', { condition: 'text', subject: '', expected: '备注', timeoutMs: 4000 }, [{ timeoutMs: 30000 }]],
    ['cdp_shortcut', { ref, key: 'Tab', modifiers: ['Shift'], waitForText: [],
      externalEffect: false, confirmBeforeAction: false }, [{ modifiers: ['Ctrl'] }]],
    ['dom_fill', fill, [{ value: null }]],
    ['cdp_type', { ref, value: '白', waitForText: [] }, [{ value: '' }, { value: '字'.repeat(257) }]],
  ] as const) {
    const validator = validators.get(name)!;
    expect(validator.check(valid), name).toBe(true);
    for (const bad of invalid) expect(validator.check({ ...valid, ...bad }), name).toBe(false);
  }
  expect(() => checkArgs('dom_scan', { ...scan, scope: 'single_page', mode: 'page', nextRef: ref })).toThrow();
});

it('checks the batch item schema and worker guard before any edit', () => {
  const schema = validators.get('dom_fill_batch')!;
  const first = { ref, value };
  const second = { ref: 'r-abc000000000000000000002', value: '' };
  const valid = { fields: [first, second], waitForText: [] };
  expect(schema.check(valid)).toBe(true);
  expect(() => checkArgs('dom_fill_batch', valid)).not.toThrow();
  for (const invalid of [
    { fields: [first] }, { fields: Array(21).fill(first) }, { fields: [first, null] },
    { fields: [first, { ref: second.ref }] }, { fields: [first, { ...second, value: 9 }] },
    { fields: [first, { ...second, value: '文'.repeat(8193) }] },
    { fields: [first, { ...second, action: 'dom_click' }] },
    { waitForText: ['提交'] }, { verify: true }, { field: first },
  ]) {
    const args = { ...valid, ...invalid };
    expect(schema.check(args)).toBe(false);
    expect(() => checkArgs('dom_fill_batch', args)).toThrow();
  }
  for (const item of [first, { ...second, ref: 'invented' }])
    expect(() => checkArgs('dom_fill_batch', { ...valid, fields: [first, item] })).toThrow(/ref/);
});

// Freeze the actual Pi inputs at each decision. Both arms start from the same
// prefix, so one wrong choice cannot change the difficulty of the next case.
type Frame = { tools: string[]; receipts: string[] };
async function capture() {
  const binding = { tabId: 123, origin: 'https://example.invalid', marker: 'fixture', documentId: 'doc' };
  const field = { ref, label: '备注', role: 'textbox', disabled: false, value: '旧备注' };
  const buttons = Array.from({ length: 60 }, (_, i) => ({
    ref: 'r-' + String(i).padStart(24, '0'), role: 'button', disabled: false, label: i ? '条目' + i : '提交',
  }));
  const before = { title: '表单', url: binding.origin + '/', text: '草稿', controls: [field, ...buttons] };
  const after = { ...before, controls: [{ ...field, value, focused: true }, ...buttons] };
  transport.observe.mockResolvedValueOnce(after);
  transport.execute.mockResolvedValueOnce({ summary: '已观察', data: before })
    .mockResolvedValueOnce({ summary: '已核实', data: { dispatched: true, verified: true, mode: 'replace' } });
  const run = await db.startRun((await db.createConversation()).id, task);
  const frames: Frame[] = [];
  const requests = vi.spyOn(native, 'request');
  try {
    const model = respondWith(async ({ input, tools }) => {
      frames.push({ tools: tools.map(t => t.name), receipts: input.filter(m => m.role === 'toolResult').map(m => m.content) });
      return actions[frames.length - 1] ?? { text: final };
    });
    await new PiTurn(run, { ...binding, bind: async () => binding }, model, () => {}).drive();
    expect((await db.getRun(run.id))?.status).toBe('completed');
    expect((await db.listActions(run.id)).map(a => [a.tool, a.status])).toEqual(actions.map(a => [a.name, 'succeeded']));
    const full = requests.mock.calls.flatMap(([method, p]) => method === 'pi.next' && p.receipt ? [p.receipt.text] : []);
    return { frames, full };
  } finally {
    requests.mockRestore();
  }
}

type Choice = { name: string; args: Record<string, unknown> } | { text: string };
function grade(step: number, choice: Choice, allowed: string[]) {
  const expected = actions[step];
  if ('text' in choice) return expected ? 'premature' : choice.text.trim() === final ? 'pass' : 'wrong_answer';
  if (!allowed.includes(choice.name) || expected?.name !== choice.name) return 'wrong_tool';
  if (!validators.get(expected.name)!.check(choice.args)) return 'invalid_arguments';
  try { checkArgs(choice.name, choice.args); } catch { return 'executor_rejected'; }
  if (step === 1 && (choice.args.ref !== ref || choice.args.mode !== 'replace' || choice.args.value !== value))
    return 'wrong_edit';
  return 'pass';
}

function requestFor(step: number, frame: Frame, receipts: string[], all: boolean) {
  const input: unknown[] = [{ role: 'user', content: task }];
  for (const [i, { name, args, id }] of actions.slice(0, step).entries()) {
    const call_id = 'call_' + id;
    const output = receipts[i];
    input.push({ type: 'function_call', call_id, name, arguments: JSON.stringify(args) },
      { type: 'function_call_output', call_id, output });
  }
  return { instructions, input, tools: all ? schemas : schemas.filter(t => frame.tools.includes(t.name)),
    parallel_tool_calls: false, store: false, max_output_tokens: 1024 };
}

function parseChoice(output: any[]): Choice {
  const call = output.find(item => item.type === 'function_call');
  if (!call) return { text: output.find(item => item.type === 'message')?.content?.[0]?.text ?? '' };
  let args;
  try { args = JSON.parse(call.arguments); } catch { args = null; }
  return { name: call.name, args };
}

// Opt-in only, never run a sampled action, never load a real browser, profile or journal.
async function compare(model: string, frames: Frame[], full: string[], key: string | undefined, send = fetch) {
  if (!key) throw Error('评测真实模型需要显式设置 OPENAI_API_KEY。');
  const report = [];
  for (let trial = 0; trial < 2; trial++) {
    for (const [step, frame] of frames.entries()) {
      for (const all of [trial === 0, trial !== 0]) {
        const request = requestFor(step, frame, all ? full : frame.receipts, all);
        const start = Date.now();
        const response = await send('https://api.openai.com/v1/responses', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, ...request }),
        });
        if (!response.ok) throw Error('评测请求失败 HTTP ' + response.status);
        const data = await response.json();
        const score = data.status === 'completed' ? grade(step, parseChoice(data.output), frame.tools) : 'incomplete';
        report.push({ trial, step, arm: all ? 'full' : 'active', score, inputTokens: data.usage?.input_tokens,
          outputTokens: data.usage?.output_tokens, elapsedMs: Date.now() - start });
      }
    }
  }
  return report;
}

const benchmark = process.env.npm_lifecycle_event === 'eval:tools';
it('compares a full catalog and journal with actual per-step tools and receipts', async () => {
  const { frames, full } = await capture();
  expect(frames).toHaveLength(3);
  expect(frames[0].tools).not.toContain('dom_fill');
  expect(frames[1].tools).not.toContain('cdp_click');
  expect(frames[1].tools).not.toContain('dom_fill_batch');
  const result = frames[2].receipts[1];
  expect(JSON.parse(full[1]).page.controls).toHaveLength(61);
  expect(JSON.parse(result).data.observation.field.valueMatchesRequest).toBe(true);
  expect(tokenCount(result)).toBeLessThan(tokenCount(full[1]) / 5);
  const rows = frames.map((frame, step) => {
    expect(grade(step, actions[step] ?? { text: final }, frame.tools)).toBe('pass');
    const arm = (all: boolean) => requestFor(step, frame, all ? full : frame.receipts, all);
    return { step, fullTools: schemas.length, activeTools: frame.tools.length,
      fullTokens: tokenCount(JSON.stringify(arm(true))), activeTokens: tokenCount(JSON.stringify(arm(false))) };
  });
  expect(rows.every(row => row.activeTokens < row.fullTokens)).toBe(true);
  expect(grade(1, parseChoice([{ type: 'function_call', name: 'dom_fill', arguments: '{}' }]), frames[1].tools)).toBe('invalid_arguments');
  expect(grade(1, { name: 'dom_fill', args: { ...fill, ref: 'invalid' } }, frames[1].tools)).toBe('executor_rejected');
  expect(grade(1, { name: 'dom_fill', args: { ...fill, value: '错误' } }, frames[1].tools)).toBe('wrong_edit');
  expect(grade(2, actions[1], frames[2].tools)).toBe('wrong_tool');
  expect(grade(2, { text: '已提交' }, frames[2].tools)).toBe('wrong_answer');
  const simulated = await compare('fixture', frames, full, 'fixture', async (_, init) => {
    const { input, tools, store } = JSON.parse(String(init?.body));
    const step = (input.length - 1) / 2;
    const action = actions[step];
    expect(store).toBe(false);
    expect([schemas.length, frames[step].tools.length]).toContain(tools.length);
    if (step) {
      expect(input.at(-1).call_id).toBe(input.at(-2).call_id);
      expect(input.at(-1).output).toBe((tools.length === schemas.length ? full : frames[step].receipts)[step - 1]);
    }
    const item = action ? { type: 'function_call', name: action.name, arguments: JSON.stringify(action.args) }
      : { type: 'message', content: [{ type: 'output_text', text: final }] };
    return Response.json({ status: 'completed', output: [item] });
  });
  expect(simulated).toHaveLength(12);
  expect(simulated.every(row => row.score === 'pass')).toBe(true);
  if (benchmark) {
    console.table(rows);
    console.log('dom_fill tokens', { full: tokenCount(full[1]), projected: tokenCount(result) });
    if (process.env.TAB_PILOT_EVAL_MODEL)
      console.table(await compare(process.env.TAB_PILOT_EVAL_MODEL, frames, full, process.env.OPENAI_API_KEY));
  }
}, benchmark ? 600000 : 15000);
