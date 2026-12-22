import assert from 'node:assert/strict';
import test from 'node:test';
import { TurnBudget } from '../dist/turn-budget.js';
import { minute } from '../dist/shared/turn-budget.js';

function step(budget, progress = false) {
  assert.equal(budget.startRound(), undefined);
  if (progress) budget.progress();
  return budget.snapshot;
}

test('idle work warns at 80%, reserves two calls and cannot open more browser actions', () => {
  const b = new TurnBudget();
  for (let n = 1; n <= 98; ++n) {
    const snapshot = step(b);
    assert.equal(snapshot.phase, n < 80 ? 'normal' : 'warning');
    assert.equal(b.allows('dom_click'), true);
    assert.equal(b.canContinue, n < 98);
  }
  assert.equal(step(b).phase, 'closing');
  assert.equal(b.canContinue, false);
  assert.equal(b.allows('dom_click'), false);
  assert.equal(b.allows('update_plan'), true);
  assert.equal(step(b).phase, 'closing');
  assert.equal(b.allows('update_plan'), false);
  assert.equal(b.allows('report_partial_result'), true);
  assert.match(b.startRound(), /100 次/);
});

test('extends calls only with recent distinct rounds, up to 300, with no change to the clock', () => {
  const b = new TurnBudget();
  for (let n = 1; n <= 90; n++) step(b, n === 80 || n === 81 || n === 90);
  b.progress();
  assert.equal(b.snapshot.callLimit, 100); // one expired, one replay
  assert.equal(step(b, true).callLimit, 100);
  assert.equal(step(b, true).callLimit, 150);
  const deadline = b.deadline;
  while (b.round < 300) step(b, true);
  assert.equal(b.deadline, deadline);
  assert.equal(b.snapshot.callLimit, 300);
  assert.match(b.startRound(), /300 次/);
});

test('counts only active time, spends each extension once and caps time at 30 minutes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const b = new TurnBudget();
  const initialDeadline = b.deadline;
  t.mock.timers.tick(12 * minute);
  assert.equal(step(b, true).phase, 'warning');
  b.setWaiting(true);
  assert.equal(b.canContinue, false);
  t.mock.timers.tick(70 * minute);
  assert.equal(b.expired, false);
  b.setWaiting(false);
  assert.equal(b.canContinue, true);
  assert.equal(b.deadline, initialDeadline + 70 * minute);
  for (const minutes of [15, 20, 25, 30]) {
    t.mock.timers.setTime(b.deadline - minutes * minute * 0.1);
    step(b, true);
    assert.equal(b.snapshot.timeLimitMs, minutes * minute);
    step(b, true);
    step(b, true);
    assert.equal(b.snapshot.timeLimitMs, Math.min(30, minutes + 5) * minute);
    assert.equal(b.snapshot.callLimit, 100);
  }
  t.mock.timers.setTime(b.deadline);
  assert.match(b.startRound(), /30 分钟/);
});

test('a time-limited turn enters bounded wrap-up even with many calls remaining', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const b = new TurnBudget();
  step(b, true);
  step(b, true);
  t.mock.timers.tick(14 * minute);
  assert.equal(step(b, true).phase, 'closing');
  assert.equal(step(b, true).phase, 'closing');
  assert.match(b.startRound(), /收尾/);
});
