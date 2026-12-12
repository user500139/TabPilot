import { expect, it } from 'vitest';
import type { HistoryMessage, Role, Run } from '../extension/history/types';
import { transcriptRows } from '../extension/entrypoints/sidepanel/transcript';

function message(seq: number, taskId: string, role: Role, text: string): HistoryMessage {
  return { id: 'm' + seq, seq, createdAt: seq, conversationId: 'c', taskId, role, text };
}

function run(id: string, status: Run['status'], detail?: string, createdAt = 1): Run {
  return { id, status, detail, createdAt, updatedAt: createdAt, conversationId: 'c', input: '输入 ' + id };
}

it('keeps an unresolved reply in its original turn and never repeats it in the notice', () => {
  const first = message(1, 'a', 'user', '请提交');
  const uncertain = message(3, 'a', 'assistant', '已点击提交，仍需核实。');
  const followUp = message(4, 'b', 'user', '再查一下');
  const answer = message(5, 'b', 'assistant', '已查到提交记录。');
  const a = run('a', 'uncertain', uncertain.text);
  const rows = transcriptRows({
    messages: [first, message(2, 'a', 'tool', 'click'), uncertain, followUp, answer],
    runs: [run('b', 'completed'), a],
  });
  expect(rows).toEqual([
    { kind: 'message', message: first },
    { kind: 'message', message: uncertain },
    { kind: 'notice', run: a },
    { kind: 'message', message: followUp },
    { kind: 'message', message: answer },
  ]);
});

it('keeps older status-only explanations beside their input without inventing an assistant reply', () => {
  const legacy = run('a', 'uncertain', '上次没有看到回执。');
  const messages = [message(1, 'a', 'user', '报名'), message(2, 'b', 'user', '查一下')];
  const rows = transcriptRows({ messages, runs: [run('b', 'running'), legacy] });
  expect(rows).toEqual([
    { kind: 'message', message: messages[0] },
    { kind: 'notice', run: legacy, detail: legacy.detail },
    { kind: 'message', message: messages[1] },
  ]);
});

it('attaches a single notice after the latest visible message including extra input', () => {
  const inputs = [message(1, 'a', 'user', '找商品'), message(2, 'a', 'user', '只要三件')];
  const runA = run('a', 'paused', '已断开');
  const rows = transcriptRows({ messages: [...inputs, message(3, 'a', 'tool', 'read')], runs: [runA] });
  expect(rows).toEqual([
    ...inputs.map(message => ({ kind: 'message', message })),
    { kind: 'notice', run: runA, detail: runA.detail },
  ]);
});

it('places pre-message failures in legacy histories without moving later messages', () => {
  const failed = run('a', 'failed', '旧页面绑定失败', 2);
  const earlier = message(1, 'b', 'assistant', '好的');
  const later = message(3, 'c', 'user', '你好');
  const rows = transcriptRows({ messages: [earlier, later], runs: [failed] });
  expect(rows).toEqual([
    { kind: 'message', message: earlier },
    { kind: 'notice', run: failed, input: failed.input, detail: failed.detail },
    { kind: 'message', message: later },
  ]);
});
